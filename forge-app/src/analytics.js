// Mixpanel forwarder for the Forge resolver side of the funnel — mirrors the raw-fetch Import API style
// of the root Workers' src/analytics/mixpanelClient.ts (itself copied from conf-app's
// functions/service/mixpanelService.ts): no SDK, one POST, Basic auth over the project token,
// best-effort (never throws, never blocks a resolver response).
//
// Duplicated here rather than imported from src/analytics/ because forge-app is a SEPARATE pnpm package
// with its OWN Forge bundler (CLAUDE.md: "forge-app/ — the Forge app (separate pnpm package)") that only
// resolves files inside forge-app/ — it cannot reach the root src/ tree. Keep the event catalog in sync
// by hand with src/analytics/miniSiteEvents.ts's header comment (naming convention, privacy rules,
// common dimensions). Which events the Custom UI may report, and with which properties, is clientEvents.js.
//
// Egress: Forge Custom UI / resolver code cannot use the platform `fetch` global for external hosts —
// only requests routed through `@forge/api`'s `fetch` (or a declared `remote` via invokeRemote) actually
// leave the Forge sandbox, and only to hosts listed under manifest.yml's `permissions.external.fetch.
// backend` (api.mixpanel.com is declared there). See index.js's header comment for the invokeRemote/FIT
// vs api.fetch distinction — this path is the latter (no FIT, doesn't need one: Mixpanel isn't the
// control Worker, there's nothing to authorize here beyond the project token itself).
import { fetch as forgeFetch } from '@forge/api';
import internalSites from './internal-sites.json';

const IMPORT_ENDPOINT = 'https://api.mixpanel.com/import';

const SEND_TIMEOUT_MS = 3000;
const INTERNAL_CLOUD_IDS = new Set(Object.values(internalSites.sites));

const UNKNOWN_CLOUD_ID = 'unknown_cloud_id';
const UNKNOWN_ENVIRONMENT_TYPE = 'unknown_environment_type';

/**
 * Send one Mixpanel event via the Import API. Best-effort: a missing token, a network error, a non-2xx or a
 * hung connection ends quietly within SEND_TIMEOUT_MS and never throws. A resolver the user is waiting on must
 * still not await this: Forge has no background work after a resolver returns, so the wait would reach the user.
 *
 * @param {string} name one of the MINI_SITE_EVENT_NAMES catalog (src/analytics/miniSiteEvents.ts)
 * @param {Record<string, string|number|boolean>} properties counts, sizes, durations and bounded reasons only
 * @param {{ cloudId?: string, environmentType?: string }} context cloudId must come from the Forge context
 */
export async function sendMixpanelEvent(name, properties, context) {
  const token = process.env.MIXPANEL_TOKEN;
  if (!token) return; // not configured yet: silent no-op

  const cloudId = context?.cloudId || UNKNOWN_CLOUD_ID;
  const payload = [
    {
      event: name,
      properties: {
        ...properties,
        cloud_id: cloudId,
        site_type: !context?.cloudId ? 'unknown' : INTERNAL_CLOUD_IDS.has(cloudId) ? 'internal' : 'external',
        traffic_source: 'forge',
        environment_type: context?.environmentType || UNKNOWN_ENVIRONMENT_TYPE,
        // Discriminates this app from conf-app's lite/full/diagramly in the shared project. Keep in lockstep
        // with src/analytics/miniSiteEvents.ts's PRODUCT_TYPE.
        product_type: 'mini-sites',
        token,
        // Unix epoch SECONDS, the unit src/analytics/miniSiteEvents.ts documents for service events.
        time: Math.floor(Date.now() / 1000),
        $insert_id: crypto.randomUUID(),
        distinct_id: cloudId,
      },
    },
  ];

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), SEND_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([
      forgeFetch(IMPORT_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Basic ${Buffer.from(`${token}:`).toString('base64')}`,
        },
        body: JSON.stringify(payload),
      }),
      timeout,
    ]);
    if (!res.ok) console.warn(`mini-sites: mixpanel import failed with status ${res.status}`);
  } catch (e) {
    console.warn('mini-sites: mixpanel import failed:', e?.message ?? e);
  } finally {
    clearTimeout(timer);
  }
}
