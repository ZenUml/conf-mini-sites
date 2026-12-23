// Usage statistics on the publish and serve paths: who an event is attributed to, and that a broken Mixpanel
// changes nothing for the user. FIT cases sign with a local key, exactly like gateway/forgeToken.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as jose from 'jose';
import worker from './index';
import dispatch from '../dispatch/index';
import { FORGE_ISSUER, appAri } from '../gateway/forgeToken';

const APP_ID = '2efdb7d9-ee5a-4294-b56a-b514e36e1a98';
const LITE_DEV = 'bc8bb5b3-09d2-4932-b68c-9b56fab8e34a';
const INSTANCE = 'itestinstance0000000000000000000';
const JWKS_URL = 'https://jwks.example/keys.json';
const b64 = (s: string) => Buffer.from(s).toString('base64');
const files = [
  { path: 'index.html', b64: b64('<!doctype html><h1>hi</h1><script src="app.js"></script>') },
  { path: 'app.js', b64: b64('document.body.dataset.ok="1"') },
];

const keys = await jose.generateKeyPair('RS256');
const jwk = { ...(await jose.exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256' };
const fit = (cloudId: string) =>
  new jose.SignJWT({ app: { id: appAri(APP_ID) }, context: { cloudId, accountId: 'account-secret' } })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(FORGE_ISSUER).setAudience(appAri(APP_ID)).setIssuedAt().setExpirationTime('5m')
    .sign(keys.privateKey);

const env = {
  ALLOWED_FORGE_APP_IDS: APP_ID, WFP_ACCOUNT_ID: 'acc', WFP_NAMESPACE: 'ns', WFP_API_TOKEN_PROVISIONING: 'wfp',
  K_GRANT: 'test-k-grant-value-for-usage-stats', DISPATCH_BASE_URL: 'https://dispatch.example',
  CONTROL_SHARED_SECRET: 's3cret', FORGE_JWKS_URL: JWKS_URL, MIXPANEL_TOKEN: 'tok', ENVIRONMENT_TYPE: 'PRODUCTION',
  MINISITES: { get: () => ({ fetch: async () => new Response('<h1>hi</h1>', { headers: { 'content-type': 'text/html' } }) }) },
};

let mixpanel: (init: RequestInit) => Promise<Response>;
let events: Array<{ event: string; properties: Record<string, unknown> }>;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;

beforeEach(() => {
  events = [];
  pending = [];
  mixpanel = async () => new Response('{}');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) return Response.json({ keys: [jwk] });
    if (url.startsWith('https://api.mixpanel.com/')) {
      events.push(...JSON.parse(String(init.body)));
      return mixpanel(init);
    }
    return Response.json({ success: true, result: { script: {} } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const call = (path: string, headers: Record<string, string>, body?: unknown) =>
  worker.fetch(new Request(`https://control.example${path}`, { method: 'POST', headers, body: body ? JSON.stringify(body) : undefined }), env as never, ctx);
const asForge = async (cloudId: string) => ({ authorization: `Bearer ${await fit(cloudId)}` });
const asPipeline = { 'x-mini-sites-secret': 's3cret' };
const named = (name: string) => events.filter((e) => e.event === name);

describe('site attribution', () => {
  it('uses the cloud id Forge signed on /publish, not the one in the query string', async () => {
    const res = await call(`/publish?instanceId=${INSTANCE}&cloudId=spoofed`, await asForge('cloud-external'), { files });
    expect(res.status).toBe(200);
    expect(named('publish_succeeded')[0]!.properties).toMatchObject({
      cloud_id: 'cloud-external', distinct_id: 'cloud-external', site_type: 'external', traffic_source: 'forge',
    });
  });

  it('carries the signed cloud id through the upload grant to a browser-direct publish', async () => {
    const minted = (await (await call(`/upload-grant?instanceId=${INSTANCE}&cloudId=spoofed`, await asForge('cloud-external'))).json()) as { url: string };
    const url = new URL(minted.url);
    url.searchParams.set('cloudId', 'spoofed-again');
    expect((await call(url.pathname + url.search, {}, { files })).status).toBe(200);
    expect(named('publish_succeeded')[0]!.properties).toMatchObject({ cloud_id: 'cloud-external', traffic_source: 'forge' });
  });

  it('carries the signed cloud id through the serve grant to the render', async () => {
    const served = (await (await call(`/serve-url?instanceId=${INSTANCE}&cloudId=spoofed`, await asForge(LITE_DEV))).json()) as { url: string };
    expect((await dispatch.fetch(new Request(served.url), env as never, ctx)).status).toBe(200);
    expect(named('render_succeeded')[0]!.properties).toMatchObject({ cloud_id: LITE_DEV, site_type: 'internal', traffic_source: 'forge' });
  });

  it('marks shared-secret traffic (the daily smoke test) as automation and ignores the site it claims', async () => {
    await call(`/publish?instanceId=${INSTANCE}&cloudId=cloud-external`, asPipeline, { files });
    const served = (await (await call(`/serve-url?instanceId=${INSTANCE}&cloudId=cloud-external`, asPipeline)).json()) as { url: string };
    await dispatch.fetch(new Request(served.url), env as never, ctx);
    for (const name of ['publish_succeeded', 'render_succeeded']) {
      expect(named(name)[0]!.properties).toMatchObject({ cloud_id: 'unknown_cloud_id', site_type: 'unknown', traffic_source: 'automation' });
    }
  });

  it('never sends the account, the instance id or a file name', async () => {
    await call(`/publish?instanceId=${INSTANCE}`, await asForge('cloud-external'), { files });
    const body = JSON.stringify(events);
    for (const banned of ['account-secret', INSTANCE, 'index.html', 'app.js']) expect(body).not.toContain(banned);
  });
});

describe('a broken Mixpanel never reaches the user', () => {
  it.each([
    ['rejects', async () => { throw new Error('down'); }],
    ['answers 500', async () => new Response('', { status: 500 })],
    ['never answers', () => new Promise<Response>(() => {})],
  ])('publishes normally when Mixpanel %s', async (_label, impl) => {
    mixpanel = impl;
    const res = await call(`/publish?instanceId=${INSTANCE}`, await asForge('cloud-external'), { files });
    expect(await res.json()).toMatchObject({ ok: true, instanceId: INSTANCE });
  });

  it('puts a time limit on every send', async () => {
    let signal: AbortSignal | null | undefined;
    mixpanel = async (init) => { signal = init.signal; return new Response('{}'); };
    await call(`/publish?instanceId=${INSTANCE}`, await asForge('cloud-external'), { files });
    await Promise.all(pending);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('still publishes and serves when the statistics code itself throws', async () => {
    const headers = await asForge('cloud-external');
    const broken = { waitUntil: () => { throw new Error('boom'); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const pub = await worker.fetch(new Request(`https://control.example/publish?instanceId=${INSTANCE}`, { method: 'POST', headers, body: JSON.stringify({ files }) }), env as never, broken);
    expect(pub.status).toBe(200);
    const served = (await (await call(`/serve-url?instanceId=${INSTANCE}`, headers)).json()) as { url: string };
    expect((await dispatch.fetch(new Request(served.url), env as never, broken)).status).toBe(200);
  });
});
