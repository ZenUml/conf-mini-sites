import { describe, expect, it, vi } from 'vitest';
import { createTracker, openFailureReason, unrecordedPublishFailure } from './usageEvents.js';

describe('createTracker', () => {
  it.each([
    ['invoke throws', () => { throw new Error('bridge down'); }],
    ['invoke rejects', async () => { throw new Error('bridge down'); }],
    ['invoke never settles', () => new Promise(() => {})],
  ])('returns at once and never throws when %s', (_label, invoke) => {
    expect(createTracker(invoke)('macro_viewed', {})).toBeUndefined();
  });

  it('sends the event through the trackEvent resolver', () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    createTracker(invoke)('macro_viewed', { has_published_site: true });
    expect(invoke).toHaveBeenCalledWith('trackEvent', { name: 'macro_viewed', properties: { has_published_site: true } });
  });
});

describe('openFailureReason', () => {
  it.each([
    [{ ok: true, url: 'https://x' }, null],
    [{ ok: false, code: 'NOT_PUBLISHED' }, null],
    [{ ok: false, code: 'CHECK_FAILED' }, 'serve_url_check_failed'],
    [{ ok: false, code: 'HTTP_502' }, 'serve_url_http_502'],
    [null, 'serve_url_unreachable'],
  ])('%j gives %s', (res, expected) => expect(openFailureReason(res)).toBe(expected));
});

describe('unrecordedPublishFailure', () => {
  it.each([
    [{ ok: true }, null],
    [{ ok: false, code: 'SECRET_DETECTED' }, null],
    [{ ok: false, code: 'BUNDLE_TOO_LARGE' }, null],
    [{ ok: false, code: 'LICENSE_INACTIVE' }, null],
    [{ ok: false, code: 'NETWORK', message: 'raw' }, 'NETWORK'],
    [{ httpStatus: 502 }, 'BAD_RESPONSE'],
  ])('%j gives %s', (res, expected) => expect(unrecordedPublishFailure(res)).toBe(expected));
});
