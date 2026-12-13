/**
 * Share bounty views: who brought a viewer to a video, counted from watching we
 * timed ourselves.
 *
 * A creator can fund a video so people who share it get paid for the viewers they
 * bring (the checker's share bounties). The link carries the sharer
 * (`/watch?v=author/permlink&s=alice`), the 3speak.tv frontend passes it into
 * POST /api/watch/start as `share`, and this file decides whether the session
 * counts as a view for that sharer. The checker reads `share_views` and does the
 * money: which bounty, caps, the split, the payout.
 *
 * 🚨 A VIEW IS ONLY EVER RECORDED FROM BEATS WE TIMED. A client claiming "I watched"
 * gets nothing: the row is written from watchBeat once the session's own measured
 * on-screen content time passes the bar, exactly like the viewer rewards above it.
 *
 * What a row holds, and what it does not:
 *   - the sharer (a Hive name they put in their own link), the video, the day;
 *   - `key`: a keyed hash that is the same for the same viewer on the same video on
 *     the same day, and nothing else. For a signed-in viewer it is made from their
 *     proven name, for anyone else from their connection's address. The day and the
 *     video are inside the hash, so two rows can never be linked across days or
 *     videos, and the address itself is never stored. It exists so the checker can
 *     count each viewer once per day.
 *   - `signed`: whether the viewer's login was proven by a token (then `key` is made
 *     from the login, so they count once a day on any device).
 *   - the user agent, so the checker can drop crawlers with its own filter.
 *   No viewer name is stored, signed in or not.
 *
 * 🚨 ONLY A WATCH ON 3SPEAK.TV COUNTS (owner, 2026-11-29), never this player embedded
 * on another site. The session must say it came from the site (`source: '3speak'`)
 * AND the browser's Origin header must be one of SHARE_ORIGINS. An embed elsewhere
 * runs from the player's own origin or the host page's, and a browser cannot fake
 * that header. A script can, which is why the Origin is not the only condition:
 *
 *   TICKET     GET /api/share/ticket?v=owner/permlink&s=sharer hands out a signed
 *              ticket for that video, that sharer and the address that asked, good
 *              for SHARE_TICKET_TTL_S. The watch session presents it as
 *              `shareTicket`, and ONE ticket writes at most ONE view (its id is
 *              claimed in SHARE_TICKETS_COLLECTION when the view is written).
 *              SHARE_TICKET_MODE: 'log' (default) counts a session without a good
 *              ticket as before and logs one `[share-ticket] ... (logged)` line;
 *              'enforce' counts only sessions with one.
 *   WALL TIME  besides the on-screen content seconds, the session must have lasted
 *              SHARE_MIN_WALL_RATIO of that bar in real time, timed here between
 *              beats (so fast playback cannot shorten it past what is plausible).
 *   LIMITS     at most SHARE_VIEWS_PER_IP_DAY views a day from one address, and
 *              SHARE_VIEWS_PER_SHARER_NET_DAY for one sharer from one network
 *              (/24, or /48 for IPv6); tickets at SHARE_TICKETS_PER_IP_HOUR per
 *              address. Counted in this process's memory under keyed hashes, never
 *              stored; 0 turns a limit off.
 *
 * Nothing counts when there is no hash secret: without one every anonymous viewer
 * would look new, and a reload loop would be a farm.
 *
 * Env:
 *   SHARE_VIEWS_COLLECTION   default share_views
 *   SHARE_MIN_SECONDS        default 30 (on-screen seconds of the video)
 *   SHARE_MIN_PCT            default 80: a video shorter than the bar counts once
 *                            this much of it was watched, so a 20 s Short can count
 *   SHARE_MIN_WALL_RATIO     default 0.5: real seconds needed, as a share of the bar
 *   SHARE_HASH_SECRET        falls back to IP_HASH_SECRET, then VIEW_IP_HASH_SECRET
 *   SHARE_TICKET_SECRET      falls back to the hash secret above
 *   SHARE_TICKET_MODE        log | enforce, default log
 *   SHARE_TICKET_TTL_S       default 3600
 *   SHARE_TICKETS_COLLECTION default share_tickets (claimed ticket ids, kept 2 days)
 *   SHARE_TICKETS_PER_IP_HOUR       default 60
 *   SHARE_VIEWS_PER_IP_DAY          default 20
 *   SHARE_VIEWS_PER_SHARER_NET_DAY  default 10
 *   SHARE_ORIGINS            hosts a counted watch may come from,
 *                            default 3speak.tv,www.3speak.tv
 */
const crypto = require('crypto');
const db = require('./db');
const { clientIp } = require('./clientIp');

const COLLECTION = process.env.SHARE_VIEWS_COLLECTION || 'share_views';
const TICKETS_COLLECTION = process.env.SHARE_TICKETS_COLLECTION || 'share_tickets';
const TICKET_TTL_S = Math.max(60, parseInt(process.env.SHARE_TICKET_TTL_S, 10) || 3600);
// A claimed ticket id only has to outlive the ticket itself.
const TICKET_CLAIM_TTL_S = 2 * 86400;
const MIN_SECONDS = Math.max(1, parseInt(process.env.SHARE_MIN_SECONDS, 10) || 30);
const MIN_PCT = Math.min(100, Math.max(1, parseFloat(process.env.SHARE_MIN_PCT) || 80));
// Rows are read by the checker's settlement a week or so later; past this nobody
// needs them, so they expire on their own.
const ROW_TTL_DAYS = 120;
const NAME_RE = /^[a-z][a-z0-9.-]{2,15}$/;

// The view counter's secret is on every player box; the inputs here start with
// `share:`, so these hashes never equal one made for anything else.
const allowedHosts = () => new Set(String(process.env.SHARE_ORIGINS || '3speak.tv,www.3speak.tv')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));

/** Is this Origin header 3speak.tv (or another host in SHARE_ORIGINS)? */
function fromSite(origin) {
  try {
    const u = new URL(String(origin || ''));
    return u.protocol === 'https:' && allowedHosts().has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const secret = () => process.env.SHARE_HASH_SECRET || process.env.IP_HASH_SECRET || process.env.VIEW_IP_HASH_SECRET || '';
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const name = (v) => String(v || '').trim().toLowerCase().replace(/^@/, '');

/**
 * At session start: does this session carry a share, and whose?
 *
 * @param {object} a
 * @param {string} a.share          the `share` field the client sent
 * @param {string|null} a.signedViewer  viewer proven by a token, if any
 * @param {string|null} a.claimedViewer viewer the client named without proof
 * @param {string} a.owner          the video's owner
 * @param {string} a.permlink       the video's key permlink
 * @param {string} a.ip             the viewer's address (used here, never stored)
 * @param {string} a.source         the session's source ('3speak' for the site)
 * @param {string} a.origin         the request's Origin header
 * @param {string} [a.ticket]       the `shareTicket` the client sent
 * @param {string} [a.videoId]      the video record's id, which the ticket names
 * @param {number} [a.now]
 * @returns {{share, shareKey, shareSigned, shareDay, shareTicket, shareTicketed}|null}
 */
function resolveShare({ share, signedViewer, claimedViewer, owner, permlink, ip, source, origin, ticket, videoId, now = Date.now() }) {
  const sharer = name(share);
  if (!NAME_RE.test(sharer)) return null;
  if (source !== '3speak' || !fromSite(origin)) return null;
  const o = name(owner);
  // The creator sharing their own video would only be paid back their own money.
  if (sharer === o) return null;
  // Nobody brings themselves, and the creator watching is not a viewer brought.
  for (const v of [signedViewer, claimedViewer].map(name)) {
    if (v && (v === sharer || v === o)) return null;
  }
  const key = secret();
  if (!key) return null;
  const day = dayKey(now);
  const video = `${o}/${String(permlink || '').toLowerCase()}`;
  const signed = name(signedViewer);
  let input;
  if (signed) {
    input = `share:v:${day}:${video}:${signed}`;
  } else {
    if (!ip || ip === 'unknown') return null;
    input = `share:ip:${day}:${video}:${String(ip).replace(/^::ffff:/i, '').toLowerCase()}`;
  }
  const t = checkTicket(ticket, { videoId, sharer, ip, now });
  if (!t.ok) {
    const where = `${video} share=${sharer}`;
    if (ticketMode() === 'enforce') {
      console.log(`[share-ticket] ${t.reason} for ${where} (refused)`);
      return null;
    }
    console.log(`[share-ticket] ${t.reason} for ${where} (logged)`);
  }
  return {
    share: sharer,
    shareKey: crypto.createHmac('sha256', key).update(input).digest('hex').slice(0, 32),
    shareSigned: !!signed,
    shareDay: day,
    shareTicket: t.ok ? t.id : null,
    shareTicketed: t.ok,
  };
}

/** The on-screen seconds a session needs before it counts. */
function threshold(durationSec) {
  const d = Number(durationSec) || 0;
  return d > 0 ? Math.min(MIN_SECONDS, (d * MIN_PCT) / 100) : MIN_SECONDS;
}

/** The real seconds, timed here between beats, a session needs before it counts. */
function wallThreshold(durationSec) {
  const r = parseFloat(process.env.SHARE_MIN_WALL_RATIO);
  const ratio = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return threshold(durationSec) * ratio;
}

/* ─── tickets ─────────────────────────────────────────────────────────────── */

const ticketMode = () => (String(process.env.SHARE_TICKET_MODE || '').trim().toLowerCase() === 'enforce' ? 'enforce' : 'log');
const ticketSecret = () => process.env.SHARE_TICKET_SECRET || secret();
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (v) => Buffer.from(String(v).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const plainIp = (ip) => String(ip || '').replace(/^::ffff:/i, '').toLowerCase();
const keyed = (key, input) => crypto.createHmac('sha256', key).update(input).digest('hex').slice(0, 32);

/** The address a ticket is bound to: the exact IPv4 address, or the IPv6 /64. */
function addressTag(key, ip) {
  const a = plainIp(ip);
  const v6 = a.includes(':') ? a.split('::')[0].split(':').filter(Boolean).slice(0, 4).join(':') : null;
  return keyed(key, `share-ticket-ip:${v6 ? `${v6}::/64` : a}`);
}

/**
 * A ticket for one video (its record id), one sharer and the asking address.
 * `<payload>.<sig>`, payload = base64url JSON { v, s, a, t, n }. Null without a secret.
 */
function issueTicket({ videoId, sharer, ip, now = Date.now() }) {
  const key = ticketSecret();
  if (!key || !videoId || !NAME_RE.test(name(sharer)) || !ip || ip === 'unknown') return null;
  const payload = b64url(JSON.stringify({
    v: String(videoId),
    s: name(sharer),
    a: addressTag(key, ip),
    t: Math.floor(now / 1000),
    n: crypto.randomBytes(12).toString('hex'),
  }));
  const sig = b64url(crypto.createHmac('sha256', key).update(`share-ticket:${payload}`).digest());
  return `${payload}.${sig}`;
}

/** { ok: true, id } for a good ticket, else { ok: false, reason }. Never throws. */
function checkTicket(ticket, { videoId, sharer, ip, now = Date.now() }) {
  if (typeof ticket !== 'string' || !ticket) return { ok: false, reason: 'missing' };
  const key = ticketSecret();
  if (!key) return { ok: false, reason: 'no_secret' };
  try {
    if (ticket.length > 600) return { ok: false, reason: 'malformed' };
    const dot = ticket.indexOf('.');
    if (dot <= 0) return { ok: false, reason: 'malformed' };
    const payload = ticket.slice(0, dot);
    const given = fromB64url(ticket.slice(dot + 1));
    const expected = crypto.createHmac('sha256', key).update(`share-ticket:${payload}`).digest();
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: 'signature' };
    const c = JSON.parse(fromB64url(payload).toString('utf8'));
    const age = Math.floor(now / 1000) - Number(c.t);
    if (!Number.isFinite(age) || age < -60 || age > TICKET_TTL_S) return { ok: false, reason: 'expired' };
    if (!videoId || String(c.v) !== String(videoId)) return { ok: false, reason: 'video' };
    if (c.s !== name(sharer)) return { ok: false, reason: 'sharer' };
    if (c.a !== addressTag(key, ip)) return { ok: false, reason: 'address' };
    if (typeof c.n !== 'string' || !/^[0-9a-f]{24}$/.test(c.n)) return { ok: false, reason: 'malformed' };
    return { ok: true, id: c.n };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

/* ─── limits, in memory ───────────────────────────────────────────────────── */

const limitNum = (envName, def) => {
  const n = parseInt(process.env[envName], 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
};
/**
 * Counts per key within one window (a day, an hour). Moving to a new window drops
 * the old counts, so memory holds one window's keys at most.
 */
function windowCounter() {
  const counts = new Map();
  let current = '';
  return {
    /** True (and counted unless `peek`) while `key` is below `limit` in `windowId`. 0 = no limit. */
    take(windowId, key, limit, { peek = false } = {}) {
      if (!limit) return true;
      if (current !== windowId) { counts.clear(); current = windowId; }
      const n = counts.get(key) || 0;
      if (n >= limit) return false;
      if (!peek) counts.set(key, n + 1);
      return true;
    },
    reset() { counts.clear(); current = ''; },
  };
}
const viewCounter = windowCounter();   // per day
const ticketCounter = windowCounter(); // per hour

/** The network part of an address: IPv4 /24, IPv6 /48 (as the viewer hashes). */
function networkOf(ip) {
  const a = plainIp(ip);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(a);
  return v4 ? `${v4[1]}.${v4[2]}.${v4[3]}.0/24` : `${a.split('::')[0].split(':').filter(Boolean).slice(0, 3).join(':')}::/48`;
}

/**
 * Which limit one more view from `ip` for `sharer` today would break: 'address',
 * 'network', or null for none. Counts the view unless `peek`.
 */
function viewLimitReason(sharer, ip, now, { peek = false } = {}) {
  const key = secret();
  if (!key || !ip || ip === 'unknown') return null;
  const day = dayKey(now);
  const perIp = limitNum('SHARE_VIEWS_PER_IP_DAY', 20);
  const perNet = limitNum('SHARE_VIEWS_PER_SHARER_NET_DAY', 10);
  const ipKey = `ip:${keyed(key, `share-limit-ip:${plainIp(ip)}`)}`;
  const netKey = `sn:${sharer}:${keyed(key, `share-limit-net:${networkOf(ip)}`)}`;
  if (!viewCounter.take(day, ipKey, perIp, { peek: true })) return 'address';
  if (!viewCounter.take(day, netKey, perNet, { peek: true })) return 'network';
  if (!peek) { viewCounter.take(day, ipKey, perIp); viewCounter.take(day, netKey, perNet); }
  return null;
}

/**
 * GET /api/share/ticket?v=owner/permlink&s=sharer → { ticket, expiresIn }
 * For the 3speak.tv watch page, when a share link brought the viewer: it hands the
 * ticket to POST /api/watch/start as `shareTicket`. Never cached.
 */
async function shareTicket(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    const v = typeof req.query?.v === 'string' ? req.query.v : '';
    const [owner, permlink] = v.split('/');
    const sharer = name(typeof req.query?.s === 'string' ? req.query.s : '');
    if (!/^[a-z0-9._-]+$/i.test(owner || '') || !/^[a-z0-9._-]+$/i.test(permlink || '') || !NAME_RE.test(sharer)) {
      return res.status(400).json({ error: 'Expected v=owner/permlink and s=<sharer>' });
    }
    const ip = clientIp(req);
    const key = ticketSecret();
    if (key && ip !== 'unknown') {
      const hour = new Date().toISOString().slice(0, 13);
      if (!ticketCounter.take(hour, keyed(key, `share-ticket-rate:${plainIp(ip)}`), limitNum('SHARE_TICKETS_PER_IP_HOUR', 60))) {
        return res.status(429).json({ error: 'Too many requests' });
      }
    }
    const video = await db.findEmbedVideo(owner, permlink) || await db.findLegacyVideo(owner, permlink);
    if (!video) return res.status(404).json({ error: 'Video not found' });
    const ticket = issueTicket({ videoId: video._id, sharer, ip });
    return res.json({ ticket, expiresIn: ticket ? TICKET_TTL_S : 0 });
  } catch (err) {
    console.error('Error issuing share ticket:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

let indexesEnsured = false;
async function ensureIndexes(database) {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    const col = database.collection(COLLECTION);
    await col.createIndex({ sid: 1 }, { unique: true });
    await col.createIndex({ owner: 1, permlink: 1, at: 1 });
    await col.createIndex({ sharer: 1, at: -1 });
    await col.createIndex({ at: 1 }, { expireAfterSeconds: ROW_TTL_DAYS * 86400 });
    await database.collection(TICKETS_COLLECTION).createIndex({ at: 1 }, { expireAfterSeconds: TICKET_CLAIM_TTL_S });
  } catch (err) {
    indexesEnsured = false;
    console.error('Failed to ensure share view indexes:', err.message);
  }
}

/**
 * On a beat: write the view once the session has been watched long enough.
 * Returns true when this beat wrote it. Never throws: a share must never break
 * the watch tracking it hangs off.
 *
 * `accumulatedMs` is the session's real watch time timed here between beats, `ip`
 * the address of this beat (only ever used for the in-memory limits).
 */
async function recordShareView(database, s, { visibleContentSeconds, accumulatedMs = 0, ip, sessionCollection }) {
  try {
    if (!s.share || s.shareCounted || s.shareRefused) return false;
    // A length only the viewer's own client reported cannot lower the bar: such a
    // session needs the full SHARE_MIN_SECONDS.
    const durSec = s.durationTrusted === false ? 0 : (s.heatmapDuration || Math.round((s.durationMs || 0) / 1000));
    if (!(visibleContentSeconds >= threshold(durSec))) return false;
    if (!(accumulatedMs / 1000 >= wallThreshold(durSec))) return false;
    const sessions = database.collection(sessionCollection);
    const refuse = async (reason, line) => {
      console.log(line);
      await sessions.updateOne({ sid: s.sid }, { $set: { shareRefused: reason } });
      return false;
    };
    const where = `${s.owner}/${s.permlink} share=${s.share}`;
    const limited = viewLimitReason(s.share, ip, Date.now(), { peek: true });
    if (limited) return refuse(`limit_${limited}`, `[share-limit] ${limited} limit reached for ${where}`);
    await ensureIndexes(database);
    if (s.shareTicket) {
      try {
        await database.collection(TICKETS_COLLECTION).insertOne({ _id: s.shareTicket, at: new Date() });
      } catch (err) {
        if (err && err.code !== 11000) throw err;
        if (ticketMode() === 'enforce') return refuse('ticket_used', `[share-ticket] reused for ${where} (refused)`);
        console.log(`[share-ticket] reused for ${where} (logged)`);
      }
    }
    const res = await database.collection(COLLECTION).updateOne(
      { sid: s.sid },
      {
        $setOnInsert: {
          sid: s.sid,
          owner: s.owner,
          permlink: s.permlink,
          type: s.type,
          sharer: s.share,
          key: s.shareKey,
          signed: !!s.shareSigned,
          // Whether the session presented a good ticket (see SHARE_TICKET_MODE).
          ticketed: !!s.shareTicketed,
          day: s.shareDay,
          userAgent: String(s.userAgent || '').slice(0, 400),
          startedAt: new Date(s.startedAt),
          at: new Date(),
        },
      },
      { upsert: true },
    );
    await sessions.updateOne({ sid: s.sid }, { $set: { shareCounted: true } });
    if (res.upsertedCount) viewLimitReason(s.share, ip, Date.now());
    return !!res.upsertedCount;
  } catch (err) {
    console.error('Failed to record share view:', err.message);
    return false;
  }
}

/** Tests only: forget the in-memory limit counters. */
function _resetLimits() {
  viewCounter.reset();
  ticketCounter.reset();
}

module.exports = {
  resolveShare, recordShareView, threshold, wallThreshold, fromSite, issueTicket, checkTicket, shareTicket,
  SHARE_VIEWS_COLLECTION: COLLECTION, _resetLimits,
};
