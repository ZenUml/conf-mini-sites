// What the Custom UI may report through the trackEvent resolver, and the only properties each event may carry.
// The browser is not trusted: anything not listed here is dropped, and a reason outside its list becomes OTHER,
// so page titles, file names and raw error text cannot reach Mixpanel. Outcomes the control and dispatch Workers
// already record (publish_succeeded, render_succeeded, validation, secret scan) are deliberately absent.
const count = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined);
const flag = (v) => (typeof v === 'boolean' ? v : undefined);
const oneOf = (values, other) => (v) => (values.includes(v) ? v : other);
const reason = (values, statusPattern, other) => (v) =>
  values.includes(v) || (typeof v === 'string' && statusPattern.test(v)) ? v : other;

const SCHEMAS = new Map([
  ['macro_viewed', { has_published_site: flag, license_active: flag }],
  ['publisher_opened', { has_published_site: flag }],
  ['folder_selected', {
    outcome: oneOf(['accepted', 'rejected']),
    reject_reason: oneOf(['invalid_html_file', 'missing_index_html']),
    file_count: count,
    total_bytes: count,
  }],
  ['license_blocked_publish', {}],
  // Publishes that never reached the Worker's publish pipeline, so the Worker could not record them.
  ['publish_failed', {
    reason: reason(
      ['NETWORK', 'GRANT_FAILED', 'BAD_RESPONSE', 'UNAUTHORIZED', 'INTERNAL', 'BAD_JSON', 'BAD_INSTANCE_ID', 'NOT_CONFIGURED'],
      /^HTTP_\d{3}$/,
      'OTHER',
    ),
    http_status: count,
    file_count: count,
    total_bytes: count,
    duration_ms: count,
  }],
  // Opens that never got a serve URL, so no request reached the dispatch Worker.
  ['render_failed', {
    reason: reason(
      ['serve_url_unreachable', 'serve_url_check_failed', 'serve_url_unauthorized', 'serve_url_internal',
        'serve_url_not_configured', 'serve_url_bad_instance_id'],
      /^serve_url_http_\d{3}$/,
      'other',
    ),
    duration_ms: count,
  }],
]);

/** The safe properties of a browser-reported event, or null when the browser may not report that event. */
export function sanitizeClientEvent(name, properties) {
  const schema = SCHEMAS.get(name);
  if (!schema) return null;
  const input = properties && typeof properties === 'object' ? properties : {};
  const out = {};
  for (const [key, clean] of Object.entries(schema)) {
    if (!Object.hasOwn(input, key)) continue;
    const value = clean(input[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}
