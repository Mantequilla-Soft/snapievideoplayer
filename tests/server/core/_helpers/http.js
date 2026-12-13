// Minimal Express stand-ins for calling a route handler directly.

export function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(body) { this.body = body; return this; },
  };
}

/**
 * Run `handler(req, res)` and resolve to { status, body }. The connection comes
 * from loopback unless `socket` says otherwise, as it does behind the local nginx,
 * so X-Real-IP / X-Forwarded-For in `headers` are believed (see clientIp.js).
 */
export async function call(handler, { body, query, headers = {}, socket = { remoteAddress: '127.0.0.1' }, ip } = {}) {
  const res = fakeRes();
  await handler({ body, query, headers, socket, ip }, res);
  return { status: res.statusCode, body: res.body };
}
