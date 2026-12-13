/**
 * The viewer's address, as far as this server can know it.
 *
 * The player runs behind a local nginx, which sets X-Real-IP to the address it saw
 * and appends that same address to X-Forwarded-For. Those headers only mean
 * something when the request really came through that proxy: a request that reaches
 * the port some other way can carry any value in them. So:
 *
 *   - they are read only when the connection's peer is a trusted proxy: loopback,
 *     plus the exact addresses in TRUSTED_PROXY_IPS;
 *   - from X-Forwarded-For only the LAST entry is taken, the one the proxy
 *     appended. Every earlier entry came from the client;
 *   - a value that is not an IP address is ignored;
 *   - CF-Connecting-IP is read only with TRUST_CF_CONNECTING_IP=true, for a box
 *     whose nginx does not restore the visitor address itself and whose origin
 *     accepts connections from Cloudflare only.
 *
 * Anything else answers the connection's own peer address.
 *
 * Env:
 *   TRUSTED_PROXY_IPS        comma list of proxy addresses besides loopback
 *   TRUST_CF_CONNECTING_IP   'true' to read CF-Connecting-IP from a trusted proxy
 */
const net = require('net');

const strip = (a) => String(a || '').trim().replace(/^::ffff:/i, '');

function isLoopback(addr) {
  const a = strip(addr);
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

const trustedProxies = () => new Set(
  String(process.env.TRUSTED_PROXY_IPS || '').split(',').map(strip).filter(Boolean),
);

/** Is `addr` a proxy whose forwarding headers we believe? Also Express's `trust proxy`. */
function isTrustedProxy(addr) {
  const a = strip(addr);
  return !!a && (isLoopback(a) || trustedProxies().has(a));
}

const asIp = (v) => {
  const a = strip(v);
  return a && net.isIP(a) ? a : null;
};

/** The client address of `req`, or 'unknown'. */
function clientIp(req) {
  const peer = strip(req?.socket?.remoteAddress);
  if (peer && isTrustedProxy(peer)) {
    const h = req.headers || {};
    if (String(process.env.TRUST_CF_CONNECTING_IP || '') === 'true') {
      const cf = asIp(h['cf-connecting-ip']);
      if (cf) return cf;
    }
    const xri = asIp(h['x-real-ip']);
    if (xri) return xri;
    const xff = String(h['x-forwarded-for'] || '').split(',').map((v) => v.trim()).filter(Boolean);
    const last = xff.length ? asIp(xff[xff.length - 1]) : null;
    if (last) return last;
  }
  return peer || 'unknown';
}

module.exports = { clientIp, isTrustedProxy };
