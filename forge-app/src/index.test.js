import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calls } from '../test-stubs/forge-api.js';
import { handler } from './index.js';

const LITE_DEV = 'bc8bb5b3-09d2-4932-b68c-9b56fab8e34a';
const context = {
  cloudId: 'cloud-external',
  accountId: 'account-secret',
  environmentType: 'PRODUCTION',
  extension: { localId: 'local-secret' },
};
const sent = () => calls.fetch.mock.calls.map(([, init]) => JSON.parse(init.body)[0]);
const settlesWithin = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('STILL WAITING'), ms))]);

beforeEach(() => {
  process.env.MIXPANEL_TOKEN = 'tok';
  calls.fetch = vi.fn(async () => ({ ok: true, status: 200 }));
  calls.invokeRemote = vi.fn();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.MIXPANEL_TOKEN;
  delete process.env.LICENSE_OVERRIDE;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('usage statistics never affect the product', () => {
  it.each(['publish', 'mintUploadGrant'])('%s answers a lapsed licence at once while Mixpanel hangs', async (fn) => {
    process.env.LICENSE_OVERRIDE = 'inactive';
    calls.fetch = vi.fn(() => new Promise(() => {}));
    expect(await settlesWithin(handler[fn]({ context, payload: {} }), 200)).toMatchObject({ code: 'LICENSE_INACTIVE' });
  });

  it('trackEvent gives up on a hung Mixpanel instead of running until Forge kills it', async () => {
    vi.useFakeTimers();
    calls.fetch = vi.fn(() => new Promise(() => {}));
    const done = vi.fn();
    handler.trackEvent({ context, payload: { name: 'publisher_opened', properties: { has_published_site: true } } }).then(done);
    await vi.advanceTimersByTimeAsync(5000);
    expect(done).toHaveBeenCalledWith({ ok: true });
  });

  it.each([
    ['no token', () => { delete process.env.MIXPANEL_TOKEN; }],
    ['network failure', () => { calls.fetch = vi.fn(async () => { throw new Error('down'); }); }],
    ['HTTP 500', () => { calls.fetch = vi.fn(async () => ({ ok: false, status: 500 })); }],
  ])('trackEvent resolves on %s', async (_label, arrange) => {
    arrange();
    const req = { context, payload: { name: 'publisher_opened', properties: { has_published_site: true } } };
    expect(await handler.trackEvent(req)).toEqual({ ok: true });
  });
});

describe('trackEvent payload', () => {
  it('takes the site from the Forge context, never from the browser', async () => {
    await handler.trackEvent({
      context,
      payload: { name: 'macro_viewed', properties: { has_published_site: true, cloud_id: 'spoofed', site_type: 'internal' } },
    });
    const [event] = sent();
    expect(event.properties).toMatchObject({
      cloud_id: 'cloud-external', distinct_id: 'cloud-external', site_type: 'external', traffic_source: 'forge',
      product_type: 'mini-sites', environment_type: 'PRODUCTION', has_published_site: true,
    });
  });

  it('marks our own sites internal', async () => {
    await handler.trackEvent({ context: { ...context, cloudId: LITE_DEV }, payload: { name: 'macro_viewed', properties: {} } });
    expect(sent()[0].properties.site_type).toBe('internal');
  });

  it('drops account, resource id and any property outside the event schema', async () => {
    await handler.trackEvent({
      context,
      payload: { name: 'publish_failed', properties: { reason: 'NETWORK', duration_ms: 5, message: 'raw text', page_title: 'Plan' } },
    });
    const body = JSON.stringify(sent());
    for (const banned of ['account-secret', 'local-secret', 'raw text', 'Plan', 'instance_id', 'account_id']) {
      expect(body).not.toContain(banned);
    }
  });

  it('replaces free text in a reason with OTHER', async () => {
    await handler.trackEvent({ context, payload: { name: 'publish_failed', properties: { reason: 'TypeError: /Users/x', duration_ms: 5 } } });
    expect(sent()[0].properties.reason).toBe('OTHER');
  });

  it('rejects outcomes only the server may report', async () => {
    for (const name of ['publish_succeeded', 'render_succeeded', 'bundle_validated', 'constructor']) {
      expect(await handler.trackEvent({ context, payload: { name, properties: {} } })).toEqual({ ok: false, code: 'UNKNOWN_EVENT' });
    }
    expect(calls.fetch).not.toHaveBeenCalled();
  });

  it('records license_blocked_publish only when the licence really is inactive', async () => {
    const req = { context, payload: { name: 'license_blocked_publish' } };
    await handler.trackEvent(req);
    expect(calls.fetch).not.toHaveBeenCalled();
    process.env.LICENSE_OVERRIDE = 'inactive';
    await handler.trackEvent(req);
    expect(sent()[0].event).toBe('license_blocked_publish');
  });
});
