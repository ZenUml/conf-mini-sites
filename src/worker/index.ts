// Cloudflare CONTROL Worker — the Forge app's provisioning backend (a Forge `remote`; CONTEXT.md 2026-06-17).
// Publish flows resolver → here over a Forge remote carrying the Forge invocation token. This Worker:
//   1. verifies the Forge invocation token (RS256/JWKS + app-id allowlist) so ONLY our Forge app can provision;
//   2. validates + secret-scans the uploaded multi-file bundle (reused pipeline);
//   3. provisions the per-instance user Worker into the dispatch namespace via the WfP REST API
//      (CloudflareWfPProvider + CloudflareWfpClient).
// It does NOT serve viewer bytes — the dispatch Worker (src/dispatch) does, gated by the resolver-minted grant.
//
// Forge already enforced the user's Confluence page permission before invoking the resolver, so there is no
// Confluence permission check here — the token check is provisioning authorization only (DESIGN §2).

import { CloudflareWfPProvider } from '../hosting/CloudflareWfPProvider';
import { CloudflareWfpClient } from '../hosting/CloudflareWfpClient';
import { validateBundle } from '../pipeline/bundleValidation';
import type { RawBundleFile } from '../pipeline/bundleValidation';
import { scanForSecrets } from '../pipeline/secretScan';
import { verifyForgeToken, forgeJwks } from '../gateway/forgeToken';
import type { ForgeTokenContext } from '../gateway/forgeToken';
import { authorizeControlCall } from '../gateway/authorize';
import type { AuthorizeVia } from '../gateway/authorize';
import { mintGrant } from '../gateway/grant';
import { mintUploadGrant, verifyUploadGrant, UPLOAD_GRANT_TTL_MS } from '../gateway/uploadGrant';
import type { InstanceHandle } from '../hosting/HostingProvider';
import { D1ProvisionedInstanceStore } from '../db/D1ProvisionedInstanceStore';
import { runUninstallSweep } from '../lifecycle/uninstallGc';
import { buildMiniSiteEvent, siteOf } from '../analytics/miniSiteEvents';
import type { EventSite, MiniSiteAnalyticsEvent, MiniSiteEventContext } from '../analytics/miniSiteEvents';
import { sendMiniSiteEvents } from '../analytics/mixpanelClient';

/** Serve-grant TTL — long enough for an iframe to load all of a bundle's assets at render, short enough to
 *  bound replay. Under Forge there is no permission-cache to couple to; this is purely the replay bound. */
const SERVE_GRANT_TTL_MS = 300_000;

export interface Env {
  /** Comma-separated Forge app ids allowed to provision (last ARI segment). */
  ALLOWED_FORGE_APP_IDS: string;
  /** Cloudflare account id owning the dispatch namespace. */
  WFP_ACCOUNT_ID: string;
  /** Dispatch namespace name, e.g. "mini-sites-dev". */
  WFP_NAMESPACE: string;
  /** Cloudflare API token (Workers Scripts:Edit) — a Worker secret. Never logged. */
  WFP_API_TOKEN_PROVISIONING: string;
  /** K_grant raw key material — the HMAC key shared with the dispatch Worker, to MINT serve grants. It also
   *  backs the UPLOAD grants minted here, under a domain-separated key (see gateway/uploadGrant.ts). Secret. */
  K_GRANT: string;
  /** Public base URL of the dispatch Worker, e.g. https://conf-mini-sites-dispatch-dev.zenuml.workers.dev */
  DISPATCH_BASE_URL: string;
  /** Shared secret (x-mini-sites-secret) for callers that don't transit Forge — CI/E2E/smoke. A Worker secret;
   *  its twin is the Forge variable the resolver reads. Forge-originated calls authenticate by FIT instead. */
  CONTROL_SHARED_SECRET: string;
  /** Optional Forge JWKS URL override (tests/staging). */
  FORGE_JWKS_URL?: string;
  /** Mixpanel project token (a Cloudflare secret) — publish-funnel analytics (validation/secret-scan/
   *  provision outcomes). Optional: sendMiniSiteEvents no-ops silently when unset, so an unconfigured
   *  token never blocks a publish. */
  MIXPANEL_TOKEN?: string;
  /** DEVELOPMENT | STAGING | PRODUCTION — per-env [vars]; stamped onto every Worker-side event. */
  ENVIRONMENT_TYPE?: string;
  /** D1 database for uninstall-driven GC bookkeeping (ProvisionedInstance). Optional: when unbound (dev not yet
   *  provisioned), all GC bookkeeping is a graceful no-op and the Worker behaves exactly as before. */
  DB?: D1Database;
  [binding: string]: unknown;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Two callers: Forge server-to-server (a remote — no browser CORS), and the Custom UI's BROWSER for the
// direct-upload publish (/upload-grant is invoked by the resolver, but /upload is POSTed from the iframe and
// DOES preflight — the OPTIONS 204 at the top of fetch() answers it). `*` is safe here because no route
// authenticates by cookie: every credential is an explicit header (FIT / shared secret) or an unforgeable
// signed grant in the URL, so a hostile origin gains nothing by being allowed to send a request it cannot sign.
const cors = (res: Response): Response => {
  const h = new Headers(res.headers);
  h.set('access-control-allow-origin', '*'); // no cookie auth anywhere; see above
  h.set('access-control-allow-headers', 'authorization, content-type');
  h.set('access-control-allow-methods', 'POST, DELETE, OPTIONS');
  return new Response(res.body, { status: res.status, headers: h });
};

const b64ToBytes = (b64: string): Uint8Array => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

// A per-instance Worker script name is `ms-<instanceId>`; the Worker name must be a valid Cloudflare script
// name. Constrain instanceId so `ms-<id>` stays ≤63 chars of [a-z0-9_-] (a uuid or nanoid qualifies).
const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,55}$/;

function makeClient(env: Env): CloudflareWfpClient {
  return new CloudflareWfpClient({ accountId: env.WFP_ACCOUNT_ID, namespace: env.WFP_NAMESPACE, apiToken: env.WFP_API_TOKEN_PROVISIONING });
}

function makeProvider(env: Env): CloudflareWfPProvider {
  return new CloudflareWfPProvider(makeClient(env));
}

/** The uninstall-GC store, or null when no D1 is bound (graceful no-op — see Env.DB). */
function makeInstanceStore(env: Env): D1ProvisionedInstanceStore | null {
  return env.DB ? new D1ProvisionedInstanceStore(env.DB) : null;
}

type AuthOk = { ok: true; via: AuthorizeVia; context: ForgeTokenContext };

// Authorize a control call — decision logic (and its tests) in gateway/authorize.ts. PRIMARY: the Forge
// invocation token Forge attaches to every resolver→control api.fetch call; when a bearer token is present
// its verification is BINDING. FALLBACK (no bearer): the x-mini-sites-secret shared secret — the CI/E2E/smoke
// credential. The log line is auth-path telemetry only — never token material (BACKEND_DESIGN logging ban).
async function authorize(request: Request, env: Env): Promise<AuthOk | { ok: false; res: Response }> {
  const decision = await authorizeControlCall(
    {
      authorization: request.headers.get('authorization'),
      sharedSecret: request.headers.get('x-mini-sites-secret'),
    },
    {
      sharedSecret: env.CONTROL_SHARED_SECRET,
      verifyToken: (token) =>
        verifyForgeToken(token, {
          getKey: forgeJwks(env.FORGE_JWKS_URL),
          allowedAppIds: (env.ALLOWED_FORGE_APP_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        }),
    },
  );
  const path = new URL(request.url).pathname;
  if (!decision.ok) {
    console.log(JSON.stringify({ evt: 'authorize', ok: false, reason: decision.reason, path }));
    return { ok: false, res: cors(json({ ok: false, code: 'UNAUTHORIZED', reason: decision.reason }, 401)) };
  }
  console.log(JSON.stringify({ evt: 'authorize', ok: true, via: decision.via, path }));
  return { ok: true, via: decision.via, context: decision.context };
}

/** The publish pipeline — validate → secret-scan → provision → analytics → GC bookkeeping. Shared verbatim by
 *  the two ways a bundle can arrive: `POST /publish` (resolver-relayed, FIT/shared-secret authorized) and
 *  `POST /upload` (browser-direct, upload-grant authorized — the ~5 MB Forge invoke-payload cap workaround).
 *  The routes differ ONLY in how they authenticate and where cloudId/site come from; the responses are
 *  byte-identical, so nothing downstream has to care which door a bundle came through. */
async function runPublish(
  files: RawBundleFile[],
  ids: { instanceId: string; cloudId: string; site: EventSite },
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { instanceId, cloudId, site } = ids;
  // Publish-funnel analytics (bundle_validated / secret_scan_rejected / publish_succeeded /
  // publish_failed — see src/analytics/miniSiteEvents.ts). Best-effort + off the response path via
  // ctx.waitUntil, same posture as the recordActive calls below: a Mixpanel outage or unset
  // MIXPANEL_TOKEN must never affect whether a publish succeeds.
  const startedAt = Date.now();
  const fileCount = files.length;
  const totalBytes = files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const analyticsCtx: MiniSiteEventContext = {
    site,
    // From the per-env [vars] in wrangler-remote.toml. Without it every Worker-side event lands as
    // unknown_environment_type and dev/staging/prod cannot be told apart in Mixpanel — which is
    // exactly what the first staging run found.
    environmentType: env.ENVIRONMENT_TYPE,
  };
  const track = (event: MiniSiteAnalyticsEvent): void => {
    try {
      const mpEvent = buildMiniSiteEvent(event, analyticsCtx, { now: Date.now, insertId: () => crypto.randomUUID() });
      ctx.waitUntil(sendMiniSiteEvents([mpEvent], { token: env.MIXPANEL_TOKEN }));
    } catch { /* a statistic must never fail the publish it describes */ }
  };

  const validated = await validateBundle(files);
  track({
    name: 'bundle_validated',
    properties: validated.ok
      ? { outcome: 'pass', file_count: fileCount, total_bytes: totalBytes }
      : { outcome: 'fail', reason: validated.error.code, file_count: fileCount, total_bytes: totalBytes },
  });
  if (!validated.ok) {
    track({
      name: 'publish_failed',
      properties: {
        reason: validated.error.code,
        http_status: validated.error.status,
        file_count: fileCount,
        total_bytes: totalBytes,
        duration_ms: Date.now() - startedAt,
      },
    });
    return cors(json({ ok: false, code: validated.error.code, message: validated.error.message }, validated.error.status));
  }
  const scan = scanForSecrets(files);
  if (scan.hits.length > 0) {
    const hit = scan.hits[0]!;
    track({
      name: 'secret_scan_rejected',
      properties: { hit_count: scan.hits.length, first_hit_kind: hit.kind, file_count: fileCount, total_bytes: totalBytes },
    });
    track({
      name: 'publish_failed',
      properties: { reason: 'SECRET_DETECTED', http_status: 422, file_count: fileCount, total_bytes: totalBytes, duration_ms: Date.now() - startedAt },
    });
    return cors(json({ ok: false, code: 'SECRET_DETECTED', message: `secret in ${hit.file}:${hit.line} (${hit.kind})` }, 422));
  }

  const handle: InstanceHandle = { id: instanceId, providerRef: `ms-${instanceId}` };
  try {
    await makeProvider(env).createInstance(handle, validated.bundle);
  } catch (e) {
    track({
      name: 'publish_failed',
      properties: { reason: 'PROVISION_FAILED', http_status: 502, file_count: fileCount, total_bytes: totalBytes, duration_ms: Date.now() - startedAt },
    });
    return cors(json({ ok: false, code: 'PROVISION_FAILED', message: e instanceof Error ? e.message : String(e) }, 502));
  }
  track({
    name: 'publish_succeeded',
    properties: { file_count: fileCount, total_bytes: totalBytes, duration_ms: Date.now() - startedAt },
  });
  // Track the provisioned instance for uninstall-driven GC, clearing any prior tombstone (a publish proves
  // the site is live). Best-effort + off the response path: provisioning already succeeded; failing to
  // record only means this instance won't be auto-collected, never that publish fails.
  const pubStore = makeInstanceStore(env);
  if (pubStore && cloudId) ctx.waitUntil(pubStore.recordActive(instanceId, cloudId).catch(() => {}));
  return cors(json({ ok: true, instanceId, entrypoint: validated.bundle.entrypoint, files: validated.bundle.files.length, warnings: scan.warnings }));
}

// Every browser-facing route answers through cors(); an UNCAUGHT throw does not. Cloudflare turns one
// into a bare 500 with no `access-control-allow-origin`, which a browser reports as a CORS failure
// rather than a server error — on 2026-09-08 that is exactly how a stack overflow in the secret
// scanner reached the user as the pre-fix "413 invoke cap" message, hiding a server fault for a day.
// So the handler body lives in `handle` and this wrapper converts any escape into a CORS-wrapped 500.
async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
  if (url.pathname === '/healthz') return cors(json({ ok: true, service: 'conf-mini-sites-control' }));

  // POST /publish?instanceId=ID  body: { files: [{ path, b64 }] } → validate + scan + provision per-instance Worker.
  if (request.method === 'POST' && url.pathname === '/publish') {
    const auth = await authorize(request, env);
    if (!auth.ok) return auth.res;

    const instanceId = url.searchParams.get('instanceId') ?? '';
    if (!INSTANCE_ID_RE.test(instanceId)) return cors(json({ ok: false, code: 'BAD_INSTANCE_ID' }, 400));

    let body: { files?: Array<{ path: string; b64: string }> };
    try { body = await request.json(); } catch { return cors(json({ ok: false, code: 'BAD_JSON' }, 400)); }
    const files: RawBundleFile[] = (body.files ?? []).map((f) => ({ path: f.path, bytes: b64ToBytes(f.b64) }));

    return runPublish(
      files,
      {
        instanceId,
        cloudId: url.searchParams.get('cloudId') ?? '',
        site: siteOf({ via: auth.via, cloudId: auth.context.cloudId }),
      },
      env,
      ctx,
    );
  }

  // POST /upload-grant?instanceId=ID&cloudId=CID → mint the short-lived credential the BROWSER uses to POST
  // a bundle straight here. WHY: Forge caps a front-end invoke() payload at ~5 MB, so the Custom UI cannot
  // relay a real prototype through the resolver (it 413s). The resolver — which IS authorized (FIT) — asks
  // for this grant instead and hands the browser a URL. Authorization for this route is exactly /publish's.
  if (request.method === 'POST' && url.pathname === '/upload-grant') {
    const auth = await authorize(request, env);
    if (!auth.ok) return auth.res;
    const instanceId = url.searchParams.get('instanceId') ?? '';
    if (!INSTANCE_ID_RE.test(instanceId)) return cors(json({ ok: false, code: 'BAD_INSTANCE_ID' }, 400));
    if (!env.K_GRANT) return cors(json({ ok: false, code: 'NOT_CONFIGURED' }, 500));

    // Prefer the VERIFIED token context; fall back to what the caller passes (shared-secret auth has no
    // token). These ride inside the signed grant, so /upload cannot be talked into a different tenant/user.
    const cloudId = auth.context.cloudId ?? url.searchParams.get('cloudId') ?? '';
    const ctxAccount = (auth.context.payload as Record<string, any>)?.context?.accountId;
    const accountId = (typeof ctxAccount === 'string' ? ctxAccount : null) ?? url.searchParams.get('accountId') ?? '';
    const now = Date.now();
    const grant = await mintUploadGrant(
      { i: instanceId, cl: cloudId, a: accountId, via: auth.via, vc: auth.context.cloudId, exp: now + UPLOAD_GRANT_TTL_MS },
      new TextEncoder().encode(env.K_GRANT),
      () => now,
    );
    const origin = new URL(request.url).origin;
    const uploadUrl = `${origin}/upload?instanceId=${encodeURIComponent(instanceId)}&cloudId=${encodeURIComponent(cloudId)}&grant=${encodeURIComponent(grant)}`;
    return cors(json({ ok: true, instanceId, url: uploadUrl, ttlMs: UPLOAD_GRANT_TTL_MS }));
  }

  // POST /upload?instanceId=ID&cloudId=CID&grant=TOKEN  body: { files: [{ path, b64 }] } → the browser-direct
  // publish. Deliberately NO authorize(): this request comes from an iframe that holds neither a Forge
  // invocation token nor the shared secret. The grant IS the credential — unforgeable (HMAC under a key
  // derived from K_GRANT, domain-separated from serve grants so a viewer's serve grant can never publish),
  // bound to this instanceId, and valid for UPLOAD_GRANT_TTL_MS. Everything after auth is the same pipeline.
  if (request.method === 'POST' && url.pathname === '/upload') {
    const path = url.pathname;
    const instanceId = url.searchParams.get('instanceId') ?? '';
    if (!INSTANCE_ID_RE.test(instanceId)) return cors(json({ ok: false, code: 'BAD_INSTANCE_ID' }, 400));
    if (!env.K_GRANT) return cors(json({ ok: false, code: 'NOT_CONFIGURED' }, 500));

    const verified = await verifyUploadGrant(
      url.searchParams.get('grant') ?? '',
      new TextEncoder().encode(env.K_GRANT),
      Date.now,
      instanceId,
    );
    if (!verified.ok) {
      // Auth-path telemetry only — never the grant itself (BACKEND_DESIGN logging ban); `path` excludes the
      // query string, which is where the token lives.
      console.log(JSON.stringify({ evt: 'authorize', ok: false, via: 'upload-grant', reason: verified.reason, path }));
      return cors(json({ ok: false, code: 'UNAUTHORIZED', reason: verified.reason }, 401));
    }
    console.log(JSON.stringify({ evt: 'authorize', ok: true, via: 'upload-grant', path }));

    let body: { files?: Array<{ path: string; b64: string }> };
    try { body = await request.json(); } catch { return cors(json({ ok: false, code: 'BAD_JSON' }, 400)); }
    const files: RawBundleFile[] = (body.files ?? []).map((f) => ({ path: f.path, bytes: b64ToBytes(f.b64) }));
    // cloudId/site come from the SIGNED grant, not the query string — the query copy is cosmetic.
    const { cl, via, vc } = verified.payload;
    return runPublish(files, { instanceId, cloudId: cl, site: siteOf({ via, cloudId: vc }) }, env, ctx);
  }

  // POST /serve-url?instanceId=ID → verify Forge token, mint a short-lived grant, return the dispatch URL.
  // The resolver derives instanceId from its (server-side) macro context, so a client can't request a grant
  // for an instance it isn't bound to; this Worker holds K_GRANT and mints — keeping the grant key and the
  // grant format (shared with the dispatch Worker's verify) in one place.
  if (request.method === 'POST' && url.pathname === '/serve-url') {
    const auth = await authorize(request, env);
    if (!auth.ok) return auth.res;
    const instanceId = url.searchParams.get('instanceId') ?? '';
    if (!INSTANCE_ID_RE.test(instanceId)) return cors(json({ ok: false, code: 'BAD_INSTANCE_ID' }, 400));
    if (!env.K_GRANT || !env.DISPATCH_BASE_URL) return cors(json({ ok: false, code: 'NOT_CONFIGURED' }, 500));

    // Only mint a serve grant if this instance actually has a published bundle. Otherwise the Custom UI would
    // embed an iframe to a non-existent per-instance Worker (blank 404); returning NOT_PUBLISHED makes it show
    // the upload panel instead.
    let exists: boolean;
    try {
      exists = await makeClient(env).workerExists(`ms-${instanceId}`);
    } catch (e) {
      return cors(json({ ok: false, code: 'CHECK_FAILED', message: e instanceof Error ? e.message : String(e) }, 502));
    }
    if (!exists) return cors(json({ ok: false, code: 'NOT_PUBLISHED', instanceId }));

    const now = Date.now();
    // Audit-only grant fields (the dispatch Worker verifies i + exp + sig; cl/a/c are for logs). Prefer the
    // verified token context; fall back to values the resolver passes (shared-secret auth has no token).
    const cloudId = auth.context.cloudId ?? url.searchParams.get('cloudId') ?? '';
    // A live view proves the site is installed and in use → clear any uninstall tombstone so a reinstalled
    // embed is never collected by the sweep. Best-effort + off the response path (never delays the render).
    const serveStore = makeInstanceStore(env);
    if (serveStore && cloudId) ctx.waitUntil(serveStore.recordActive(instanceId, cloudId).catch(() => {}));
    const ctxAccount = (auth.context.payload as Record<string, any>)?.context?.accountId;
    const accountId = (typeof ctxAccount === 'string' ? ctxAccount : null) ?? url.searchParams.get('accountId') ?? '';
    const grant = await mintGrant(
      { i: instanceId, ck: auth.context.appId, c: '', a: accountId, cl: cloudId, via: auth.via, vc: auth.context.cloudId, exp: now + SERVE_GRANT_TTL_MS },
      new TextEncoder().encode(env.K_GRANT),
      () => now,
    );
    const base = env.DISPATCH_BASE_URL.replace(/\/+$/, '');
    return cors(json({ ok: true, instanceId, url: `${base}/v/${encodeURIComponent(instanceId)}/g/${grant}/`, ttlMs: SERVE_GRANT_TTL_MS }));
  }

  // DELETE /instance?instanceId=ID → tear down the per-instance Worker (macro/page deleted — orphan cleanup).
  if (request.method === 'DELETE' && url.pathname === '/instance') {
    const auth = await authorize(request, env);
    if (!auth.ok) return auth.res;
    const instanceId = url.searchParams.get('instanceId') ?? '';
    if (!INSTANCE_ID_RE.test(instanceId)) return cors(json({ ok: false, code: 'BAD_INSTANCE_ID' }, 400));
    try {
      await makeProvider(env).deleteInstance({ id: instanceId, providerRef: `ms-${instanceId}` });
    } catch (e) {
      return cors(json({ ok: false, code: 'DELETE_FAILED', message: e instanceof Error ? e.message : String(e) }, 502));
    }
    return cors(json({ ok: true, instanceId, deleted: true }));
  }

  // POST /uninstall?cloudId=ID → Forge preUninstall trigger: tombstone every still-active instance of this
  // site. The scheduled() sweep then deletes their bundles RETENTION_MS (30 days) later. Idempotent: a repeat
  // won't reset the clock (markUninstalledByCloudId only stamps NULL rows).
  if (request.method === 'POST' && url.pathname === '/uninstall') {
    const auth = await authorize(request, env);
    if (!auth.ok) return auth.res;
    const cloudId = url.searchParams.get('cloudId') ?? '';
    if (!cloudId) return cors(json({ ok: false, code: 'BAD_CLOUD_ID' }, 400));
    const store = makeInstanceStore(env);
    if (!store) return cors(json({ ok: true, cloudId, tombstoned: 0, note: 'no DB bound' }));
    try {
      const tombstoned = await store.markUninstalledByCloudId(cloudId, new Date().toISOString());
      return cors(json({ ok: true, cloudId, tombstoned }));
    } catch (e) {
      return cors(json({ ok: false, code: 'UNINSTALL_FAILED', message: e instanceof Error ? e.message : String(e) }, 502));
    }
  }

  return cors(json({ ok: false, code: 'NOT_FOUND' }, 404));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      const err = e as { name?: string; message?: string };
      // Name + message only: never the request body or the grant (BACKEND_DESIGN logging ban), and the
      // response says nothing beyond INTERNAL so a caller learns nothing about the failure shape.
      console.log(JSON.stringify({ evt: 'unhandled', path: new URL(request.url).pathname, name: err?.name, message: err?.message }));
      return cors(json({ ok: false, code: 'INTERNAL' }, 500));
    }
  },

  // Cron sweep (wrangler [triggers] crons): delete the bundles of sites uninstalled more than RETENTION_MS ago.
  // No-op when no D1 is bound. The per-instance Worker is torn down first, then the row — a failed Worker delete
  // leaves the row for the next pass (runUninstallSweep), and the blast-radius cap bounds deletes per pass.
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const store = makeInstanceStore(env);
    if (!store) return;
    const client = makeClient(env);
    await runUninstallSweep({
      store,
      deleteWorker: (workerName) => client.deleteWorker(workerName),
      nowMs: Date.now(),
    });
  },
};
