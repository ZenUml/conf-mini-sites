// Usage statistics from the Custom UI. trackEvent runs as its own resolver invocation that the UI never awaits,
// and nothing thrown here may reach the caller: a failed statistic must not change what the user sees.
export function createTracker(invoke) {
  return (name, properties) => {
    try {
      Promise.resolve(invoke('trackEvent', { name, properties })).catch(() => {});
    } catch { /* the product continues without the statistic */ }
  };
}

/** Why a getServeUrl answer cannot be shown, or null when it can, or when nothing is published yet. */
export function openFailureReason(res) {
  if (res?.ok && res.url) return null;
  if (res?.code === 'NOT_PUBLISHED') return null;
  return res?.code ? `serve_url_${String(res.code).toLowerCase()}` : 'serve_url_unreachable';
}

// Failures the control Worker (or the licence gate) records itself; reporting them again would double count.
const RECORDED_ELSEWHERE = new Set([
  'BUNDLE_NOT_MULTIFILE', 'MISSING_INDEX_HTML', 'ABSOLUTE_PATH_REJECTED', 'PATH_TRAVERSAL_REJECTED',
  'TOO_MANY_FILES', 'BUNDLE_TOO_LARGE', 'SECRET_DETECTED', 'PROVISION_FAILED', 'LICENSE_INACTIVE',
]);

/** The reason of a failed publish that no server recorded, or null when there is nothing to add. */
export function unrecordedPublishFailure(res) {
  if (res?.ok || RECORDED_ELSEWHERE.has(res?.code)) return null;
  return res?.code ?? 'BAD_RESPONSE';
}
