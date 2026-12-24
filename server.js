const express = require('express');
const cors = require('cors');
const path = require('path');
const bodyParser = require('body-parser');
const { Readable, Transform } = require('stream');
require('dotenv').config();

const db = require('./db');
const watchTracking = require('./watchTracking');
const shareViews = require('./shareViews');
const retention = require('./retention');
const { audioEmbedFields } = require('./audioEmbed');
const { videoPlaylist } = require('./videoPlaylist');
const { ownerIsPro, proOwners } = require('./proOwner');
const { rotationOf } = require('./rotation');
const { clientIp, isTrustedProxy } = require('./clientIp');

const app = express();
const PORT = process.env.PORT || 3005;

// Trust forwarding headers only from the local nginx (loopback) or a proxy listed
// in TRUSTED_PROXY_IPS, so req.ip is the address that proxy saw rather than one a
// client put in X-Forwarded-For. Code that needs the viewer's address uses
// clientIp() (clientIp.js), which follows the same rule.
app.set('trust proxy', (addr) => isTrustedProxy(addr));

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// ============================================================================
// CONSTANTS
// ============================================================================

const { VIDEO_STATUS } = require('./videoStatus');

const PLACEHOLDER_TYPE = {
  PROCESSING: 'processing',
  FAILED: 'failed',
  DELETED: 'deleted',
  STORY_EXPIRED: 'story_expired'
};

// Stories are shorts that live for 24 hours (checker routes/stories.js writes
// `story` + `story_expires_at` on the embed doc). Past that, the embed plays this
// clip and shows this poster instead, wherever the post is embedded. Both ship with
// the player (assets/, made with the motion graphics cookbook,
// projects/story-expired-v2, variant b3: a 24h ring draining to 0h, 5s, plays
// once), so the clip never depends on an IPFS
// gateway finding it: a freshly pinned CID timed out on the first segment and the
// embed sat loading forever. PLACEHOLDER_STORY_EXPIRED_CID (ipfs://…) overrides it.
const STORY_EXPIRED_POSTER = '/assets/story-expired-v2.jpg';
// New name per clip version, so a cached old segment can never mix into a new manifest.
const STORY_EXPIRED_MANIFEST = '/assets/story-expired-v2/manifest.m3u8';

function storyExpiresAt(video) {
  if (video?.story !== true || !video.story_expires_at) return null;
  const at = new Date(video.story_expires_at);
  return Number.isNaN(at.getTime()) ? null : at;
}

function isExpiredStory(video) {
  const at = storyExpiresAt(video);
  return !!at && at.getTime() <= Date.now();
}

// Extra response fields for a story; nothing for every other video.
function storyFields(video) {
  const at = storyExpiresAt(video);
  return at ? { story: true, storyExpiresAt: at.toISOString(), storyExpired: at.getTime() <= Date.now() } : {};
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Parse and validate video parameter (owner/permlink)
 */
function parseVideoParams(videoParam) {
  if (!videoParam) {
    return { error: 'Missing video parameter (v)' };
  }
  // A repeated ?v= arrives as an array (and ?v[x]= as an object): not owner/permlink.
  if (typeof videoParam !== 'string') {
    return { error: 'Invalid video format. Expected: owner/permlink' };
  }
  
  const [owner, permlink] = videoParam.split('/');
  
  if (!owner || !permlink) {
    return { error: 'Invalid video format. Expected: owner/permlink' };
  }
  
  return { owner, permlink };
}

/**
 * Create placeholder URL object with all fallbacks pointing to same URL
 */
function createPlaceholderUrls(placeholderUrl) {
  return {
    primary: placeholderUrl,
    fallback1: placeholderUrl,
    fallback2: placeholderUrl,
    fallback3: placeholderUrl
  };
}

/**
 * Transform IPFS URL to gateway URL with fallback
 */
function transformIPFSUrl(ipfsUrl, useFallback = false) {
  const gateway = useFallback ? process.env.IPFS_GATEWAY_FALLBACK : process.env.IPFS_GATEWAY;
  // An unset placeholder CID: the callers answer "Placeholder configuration error".
  if (!ipfsUrl) return null;
  
  if (ipfsUrl.startsWith('ipfs://')) {
    const cidPath = ipfsUrl.replace('ipfs://', '');
    return `${gateway}/${cidPath}`;
  }
  
  return ipfsUrl;
}

/**
 * Get gateway URLs with CDN-first fallback chain
 */
function getVideoUrls(ipfsUrl) {
  const gateways = {
    hotcdn: 'https://hotipfs-3speak-1.b-cdn.net/ipfs',   // BunnyCDN Hotnode (primary)
    cdn: 'https://ipfs-3speak.b-cdn.net/ipfs',         // BunnyCDN IPFS (fallback - legacy pullzone)
    supernode: 'https://ipfs.3speak.tv/ipfs',          // Supernode (direct IPFS)
    audionode: 'https://ipfs-audio.3speak.tv/ipfs'     // Audionode (backup)
  };
  
  if (ipfsUrl.startsWith('ipfs://')) {
    const cidPath = ipfsUrl.replace('ipfs://', '');
    return {
      primary: `${gateways.hotcdn}/${cidPath}`,
      fallback1: `${gateways.cdn}/${cidPath}`,
      fallback2: `${gateways.supernode}/${cidPath}`,
      fallback3: `${gateways.audionode}/${cidPath}`
    };
  }
  
  return {
    primary: ipfsUrl,
    fallback1: ipfsUrl,
    fallback2: ipfsUrl,
    fallback3: ipfsUrl
  };
}

// Public origin of this player (for building self-referential proxy URLs the browser
// can reach). Overridable via env; defaults to the preview host.
const SELF_BASE = (process.env.PUBLIC_BASE_URL || 'https://preview-player.okinoko.io').replace(/\/$/, '');

// Live OpenPods stream endpoints, probed (in order) when a `?v=` has no video
// entry. Same URL scheme as any embed — the player resolves video-vs-stream so
// integrators change nothing. Env `STREAM_ENDPOINTS` is a comma-separated list
// of "apiBase|livekitWsUrl" pairs; defaults cover production (live.3speak.tv,
// where 3speak.tv and preview.3speak.tv stream since 2026-10-18), preview's old
// okinoko server and the older public hangouts API.
//
// live.3speak.tv is ALWAYS probed, last when the env list leaves it out:
// without it a running stream there answered { endedStream: true }, "This
// stream has already ended" in every embed while the stream was live. Changing
// the code default did not help a server whose env still named an older list
// (play.3speak.tv, 2026-11-17 and again 2026-11-19).
const PRODUCTION_STREAM_ENDPOINT = 'https://live.3speak.tv|wss://live.3speak.tv';
const STREAM_ENDPOINTS = parseStreamEndpoints(process.env.STREAM_ENDPOINTS
  || `${PRODUCTION_STREAM_ENDPOINT},https://hangouts.okinoko.io|wss://livekit.okinoko.io,https://hangout-api.3speak.tv|wss://livekit.3speak.tv`);

function parseStreamEndpoints(list) {
  const out = `${list},${PRODUCTION_STREAM_ENDPOINT}`
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const [api, lk] = pair.split('|').map((x) => (x || '').trim());
      return { api: (api || '').replace(/\/$/, ''), lk: lk || '' };
    })
    .filter((e) => e.api && e.lk);
  return out.filter((e, i) => out.findIndex((x) => x.api === e.api) === i);
}

// How long after a stream post a new live room of the same host still counts
// as that stream continuing.
const STREAM_CONTINUE_MS = 6 * 60 * 60 * 1000;

/** The host's live room started after the post (and not long after), newest first. */
function newerStreamOfHost(liveByEndpoint, host, postCreated) {
  let best = null;
  for (const { ep, liveStreams } of liveByEndpoint) {
    for (const st of liveStreams) {
      if (!st || st.host !== host || !st.live || (st.mode && st.mode !== 'standalone')) continue;
      const at = Date.parse(st.createdAt || '');
      if (!Number.isFinite(at) || at < postCreated - 60_000 || at > postCreated + STREAM_CONTINUE_MS) continue;
      if (!best || at > best.at) best = { ep, stream: st, at };
    }
  }
  return best;
}

// fetch with an abort timeout (Node 18+/22 global fetch).
async function fetchJsonWithTimeout(url, timeoutMs = 4000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { Accept: 'application/json' } });
    if (!r.ok) return { ok: false, status: r.status, data: null };
    return { ok: true, status: r.status, data: await r.json() };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

// Hive RPC endpoint used to tell an ended OpenPods stream (a `video.live` post
// whose room is gone) apart from a genuinely missing video.
const HIVE_API = process.env.HIVE_API || 'https://api.hive.blog';

// When author/permlink is an OpenPods stream POST (json_metadata.video.live):
// { created } (ms), else null.
async function streamPostInfo(author, permlink) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  try {
    const r = await fetch(HIVE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'condenser_api.get_content', params: [author, permlink], id: 1 }),
      signal: ac.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    const post = j?.result;
    if (!post || !post.author) return null;
    let meta = {};
    try { meta = JSON.parse(post.json_metadata || '{}'); } catch { /* not JSON */ }
    if (!meta?.video?.live) return null;
    const created = Date.parse(`${post.created || ''}Z`);
    return { created: Number.isFinite(created) ? created : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* The creator TIMELINE (chapters + link toasters), read from the Hive post's
 * json_metadata.video and sanitised in ./timeline.js.
 *
 * 🚨 NEVER ON THE PLAYBACK PATH. /api/watch and /api/embed wait at most
 * TIMELINE_WAIT_MS for it; a slower Hive node just means the response goes out
 * without one, flagged `timelinePending`, and the player asks /api/timeline in the
 * background once the video is already loading. A Hive failure is no timeline.
 *
 * Cached per post in memory: a finished lookup for TIMELINE_TTL_MS (an edit to the
 * post shows within five minutes), a failed one only briefly so a node blip is not
 * remembered as "this post has no timeline". Concurrent requests share one fetch. */
const { sanitizeTimeline, isAccount: isHiveAccount, isPermlink: isHivePermlink } = require('./timeline');
const {
  createSegmentRouter, isSegmentUrl, isPlaylistUrl, segmentRouteUrl,
  S3_BUCKET, S3_CDN_HOST, S3_DIRECT_HOST, s3Parts, s3Url,
} = require('./hlsGateways');

const TIMELINE_TTL_MS = 5 * 60 * 1000;
const TIMELINE_FAIL_TTL_MS = 30 * 1000;
const TIMELINE_WAIT_MS = 700;
const TIMELINE_FETCH_MS = 4000;
const TIMELINE_CACHE_MAX = 5000;
const timelineCache = new Map();    // 'author/permlink' -> { until, ok, timeline }
const timelineInflight = new Map(); // 'author/permlink' -> Promise<{ ok, timeline }>

async function fetchPostTimeline(author, permlink) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMELINE_FETCH_MS);
  try {
    const r = await fetch(HIVE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'condenser_api.get_content', params: [author, permlink], id: 1 }),
      signal: ac.signal,
    });
    if (!r.ok) return { ok: false, timeline: null };
    const j = await r.json();
    if (j && j.error) return { ok: false, timeline: null };
    const post = j?.result;
    // No post there (get_content answers an empty shell): a real answer, cache it.
    if (!post || !post.author) return { ok: true, timeline: null };
    let meta = {};
    try { meta = JSON.parse(post.json_metadata || '{}'); } catch { /* not JSON */ }
    return { ok: true, timeline: sanitizeTimeline(meta && meta.video) };
  } catch {
    return { ok: false, timeline: null };
  } finally {
    clearTimeout(timer);
  }
}

/** The post's timeline, from cache or Hive. Resolves to { ok, timeline }. */
function postTimeline(author, permlink) {
  if (!isHiveAccount(author) || !isHivePermlink(permlink)) {
    return Promise.resolve({ ok: true, timeline: null });
  }
  const key = `${author}/${permlink}`;
  const hit = timelineCache.get(key);
  if (hit && hit.until > Date.now()) return Promise.resolve(hit);
  if (timelineInflight.has(key)) return timelineInflight.get(key);
  const p = fetchPostTimeline(author, permlink).then((res) => {
    timelineInflight.delete(key);
    timelineCache.delete(key);
    timelineCache.set(key, { ...res, until: Date.now() + (res.ok ? TIMELINE_TTL_MS : TIMELINE_FAIL_TTL_MS) });
    // Oldest first: Map keeps insertion order, and a refresh re-inserts at the end.
    while (timelineCache.size > TIMELINE_CACHE_MAX) {
      timelineCache.delete(timelineCache.keys().next().value);
    }
    return res;
  });
  timelineInflight.set(key, p);
  return p;
}

/**
 * The fields a player response carries: `{ timeline }` when the lookup finished in
 * time (null for none), or `{ timeline: null, timelinePending: true, timelinePost }`
 * when it is still running, so the player can collect it from /api/timeline.
 */
async function timelineFields(lookup, author, permlink, startedAt) {
  if (!lookup) return { timeline: null };
  // The budget runs from the start of the REQUEST (the lookup started alongside the
  // Mongo query), so the worst case is max(Mongo, budget) rather than the sum.
  const left = Math.max(0, TIMELINE_WAIT_MS - (Date.now() - (startedAt || Date.now())));
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), left); });
  const res = await Promise.race([lookup, late]);
  clearTimeout(timer);
  if (res) return { timeline: res.timeline || null };
  return { timeline: null, timelinePending: true, timelinePost: `${author}/${permlink}` };
}

/** The lookup already started for the requested post when the doc points at that
 *  same post, else a lookup for the post the doc does point at. */
function sameTimeline(ref, owner, permlink, early) {
  if (early && ref.author === owner && ref.permlink === permlink) return early;
  return postTimeline(ref.author, ref.permlink);
}

/** Which Hive post a video doc belongs to. An embed asset may be keyed by its own
 *  permlink, so the doc's Hive link wins over the request. */
function timelinePostRef(video, isEmbed, owner, permlink) {
  if (isEmbed) {
    return { author: video.hive_author || owner, permlink: video.hive_permlink || permlink };
  }
  return { author: video.owner || owner, permlink: video.permlink || permlink };
}

// Route an HLS master manifest through the /hls rewrite proxy below (which fixes the
// legacy-encoder codec bug on the fly). Non-m3u8 URLs pass through unchanged.
// `path` lets native-player callers get a URL whose last path segment ends in .m3u8 —
// ExoPlayer infers HLS from the extension and treats a bare `/hls` as a progressive file.
// `s3` (from storagePlan) tells /hls the video has a copy in the S3 bucket.
// `strict` (see strictPlayback) tells /hls to fetch `url` and its children from that
// one source only, with no race and no fallback.
function proxiedManifest(url, path = 'hls', { s3 = false, strict = false } = {}) {
  if (!url || typeof url !== 'string' || !/\.m3u8(\?|$)/i.test(url)) return url;
  // Our own files (the expired-story clip) need no gateway race.
  if (url.startsWith(`${SELF_BASE}/`)) return url;
  return `${SELF_BASE}/${path}?u=${encodeURIComponent(url)}${s3 ? '&s3=1' : ''}${strict ? '&strict=1' : ''}`;
}

/**
 * `?strict=1` on /api/watch or /api/embed: play only from the source storagePlan
 * assigned (the S3 zone for an archived video, the hot zone for a hot one), never
 * a fallback. For checking that a copy really works (the S3 migrator's preview);
 * a viewer gains nothing from it, and anyone who sets it only loses their own
 * fallbacks. Only for a video with an S3 copy: a plain IPFS video has no single
 * assigned source, so it plays as usual and `strict` comes back false.
 */
function strictPlayback(req, result) {
  return req.query.strict === '1' && result.s3 === true && !result.isPlaceholder;
}

// True if a CODECS="..." string lists a video codec. Old 3Speak encodes wrongly
// declared audio only (mp4a) with no avc1, so strict players (Firefox/MSE) built an
// audio-only decoder and the video never rendered.
function codecsHaveVideo(codecs) {
  return /avc1|avc3|hvc1|hev1|vp0?9|av01|dvh1/i.test(codecs || '');
}

// IPFS gateways to try for a manifest, hot/primary first — same set as getVideoUrls().
// /hls races these so a video that migrated off the hot zone still plays, while one
// that's gone everywhere fails FAST instead of hanging on a dead gateway.
const HLS_GATEWAYS = [
  'https://hotipfs-3speak-1.b-cdn.net',
  'https://ipfs-3speak.b-cdn.net',
  'https://ipfs.3speak.tv',
  'https://ipfs-audio.3speak.tv',
];
// Gateways that answer us fine server-side but omit `Access-Control-Allow-Origin`, so a
// browser cannot read them. Serving a manifest whose child URLs point at one of these
// breaks playback everywhere except Safari — see the tiering in the /hls handler.
// Verify with: curl -sI -H 'Origin: https://preview.3speak.tv' <gw>/ipfs/<cid>/480p/index.m3u8
const NON_CORS_GATEWAYS = [
  'https://ipfs.3speak.tv',
];
// Hosts /hls and /ipfs-proxy may fetch from: the gateways above plus the configured
// IPFS_GATEWAY / IPFS_GATEWAY_FALLBACK. Matching only the URL's SHAPE is not enough:
// `https://<any host>/ipfs/...` would make this server fetch any host and, through
// /ipfs-proxy, serve its bytes from our origin.
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch (_) { return null; } };
const PROXY_GATEWAY_HOSTS = new Set(
  [...HLS_GATEWAYS, process.env.IPFS_GATEWAY, process.env.IPFS_GATEWAY_FALLBACK].map(hostOf).filter(Boolean)
);

// The gateway URLs to try for one IPFS object, the named gateway first. The path after
// /ipfs/ is gateway-independent, so a URL on a gateway we do not know is still served
// from ours; that host itself is never contacted. Every candidate must still sit under
// /ipfs/ once parsed, so `..` cannot climb out to another path on a gateway.
function gatewayCandidates(upstream) {
  const cidPath = upstream.replace(/^https:\/\/[^/]+\/ipfs\//i, '');
  const named = upstream.replace(/\/ipfs\/.*$/i, '');
  const bases = PROXY_GATEWAY_HOSTS.has(hostOf(named)) ? [named, ...HLS_GATEWAYS] : HLS_GATEWAYS;
  const candidates = [];
  for (const gwBase of bases) {
    const u = `${gwBase}/ipfs/${cidPath}`;
    let parsed;
    try { parsed = new URL(u); } catch (_) { continue; }
    if (!parsed.pathname.startsWith('/ipfs/') || !PROXY_GATEWAY_HOSTS.has(parsed.hostname.toLowerCase())) continue;
    if (!candidates.includes(u)) candidates.push(u);
  }
  return { cidPath, candidates };
}

// How long to wait for a gateway to return the master manifest before treating it as
// unavailable. The file itself is only a couple KB, but a video that has migrated to
// COLD IPFS can need a while to resolve the CID the first time (DHT lookup + fetch) —
// 5s was cutting off slow-but-alive gateways. Kept generous; env-tunable. NB: this
// only extends waits for gateways that HANG — a 404/502 (a genuinely dead video)
// still rejects fast, so the watch-page "unavailable" hint isn't much delayed.
const HLS_FETCH_TIMEOUT_MS = (() => {
  // Robust against a missing/blank/garbage/negative override — anything that isn't a
  // sane positive number (≥1s) falls back to the default rather than, say, a negative
  // that would fire the abort immediately and mark every video unavailable.
  const n = Number(process.env.HLS_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 7500;
})();

// The S3 sources need no CID lookup, and a Bunny zone out of credit refuses at
// once, so a hang there is an outage: give up sooner and try the next source.
const S3_FETCH_TIMEOUT_MS = (() => {
  const n = Number(process.env.S3_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 200 ? n : 3000;
})();

// The most a playlist body may weigh. A real one is small: about 35 bytes a segment,
// so even a ten-hour video at 6 s segments stays near 200 KB. Reading stops (and the
// fetch is aborted) the moment a body passes this, so at most this much is ever held.
const HLS_MAX_PLAYLIST_BYTES = (() => {
  const n = Number(process.env.HLS_MAX_PLAYLIST_BYTES);
  return Number.isInteger(n) && n >= 1024 ? n : 2 * 1024 * 1024;
})();

/**
 * The body of one playlist response, as text without any leading byte order mark or
 * whitespace (hls.js wants `#EXTM3U` as the very first characters). Throws when the
 * body is larger than HLS_MAX_PLAYLIST_BYTES or does not start with `#EXTM3U`, and
 * stops reading as soon as either is known: a body that is not a playlist is dropped
 * after its first chunk, never read to the end. Runs inside the caller's timeout.
 */
async function readPlaylist(r, ac) {
  const refuse = (why, reader) => {
    (reader ? reader.cancel() : r.body?.cancel())?.catch(() => { /* already closed */ });
    ac.abort();
    return new Error(why);
  };
  if (Number(r.headers.get('content-length')) > HLS_MAX_PLAYLIST_BYTES) throw refuse('playlist too large');
  if (!r.body) throw new Error('not a manifest');
  const reader = r.body.getReader();
  const decoder = new TextDecoder(); // drops a UTF-8 byte order mark itself
  let text = '';
  let bytes = 0;
  let started = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > HLS_MAX_PLAYLIST_BYTES) throw refuse('playlist too large', reader);
    text += decoder.decode(value, { stream: true });
    if (!started) {
      const head = text.trimStart();
      if (head.length >= 7) {
        if (!head.startsWith('#EXTM3U')) throw refuse('not a manifest', reader);
        started = true;
      }
    }
  }
  text = (text + decoder.decode()).trimStart();
  if (!text.startsWith('#EXTM3U')) throw new Error('not a manifest');
  return text;
}

/**
 * GET /hls?u=<encoded upstream master .m3u8 URL>
 *
 * Two jobs in one tiny proxy:
 *  1. WORKAROUND for the legacy 3Speak encoder bug (~90% of pre-2026 videos): their
 *     HLS master declares CODECS="mp4a.40.2" (audio only) and omits the H.264 video
 *     codec, so strict players build an audio-only decoder and never render the video.
 *     ONLY when the master declares codecs without a video one, we strip the misleading
 *     CODECS attribute so the player detects the real codecs from the segments.
 *  2. GATEWAY RACE: try the hot zone first (the fast common path); if it's gone, race
 *     every other gateway in parallel and serve the first that answers. A video that
 *     migrated off the hot zone still plays, and one that's genuinely gone fails FAST
 *     with a 504 (short per-gateway timeout) instead of the old sequential per-gateway
 *     stall that could hang ~70s each and hide the "video no longer available" state
 *     behind a minutes-long spinner.
 *
 * Variant playlists come back through /hls too, and their segments point at /seg
 * (3., below). Segment BYTES never pass through this server (except the non-CORS
 * case). Fail-open: a rewrite bug 302s to the reachable manifest.
 *
 *  3. SEGMENT GATEWAY: Bunny answers for playlists and the segments it cached
 *     earlier, but hangs or trickles on the rest of an unannounced CID, and its
 *     cache is mixed segment by segment. So every segment goes through /seg, which
 *     decides for that one segment and redirects (hlsGateways.js).
 *
 *  4. S3 (issue #54): `u` may also be in our S3 bucket (an archived video: the S3
 *     zone, then the bucket direct, then IPFS), and `s3=1` says an IPFS video has
 *     a copy there (the hot zone, then S3, then the other gateways). The S3 URLs
 *     are built from the CID path on our own hosts and bucket, never taken from
 *     the request. `s3=1` is passed on to every child playlist and segment.
 */
const routeSegment = createSegmentRouter();

app.get(['/hls', '/hls/manifest.m3u8'], async (req, res) => {
  const upstream = String(req.query.u || '');
  // Only proxy https manifests on an IPFS gateway or in our S3 bucket — never an
  // open redirector/SSRF vector.
  const inBucket = s3Parts(upstream);
  if ((!inBucket && !/^https:\/\/[a-z0-9.-]+\/ipfs\//i.test(upstream)) || !/\.m3u8(\?|$)/i.test(upstream)) {
    return res.status(400).send('bad manifest url');
  }
  const hasS3 = !!inBucket || (req.query.s3 === '1' && !!S3_BUCKET);
  const strict = req.query.strict === '1';
  // The path after /ipfs/ (CID + file) is gateway-independent — try it everywhere.
  // An S3 path is the same CID + file under the bucket.
  const { cidPath, candidates } = gatewayCandidates(
    inBucket ? `${HLS_GATEWAYS[0]}/ipfs/${inBucket.cidPath}` : upstream
  );
  if (!candidates.length) return res.status(400).send('bad manifest url');

  const fetchManifest = async (u) => {
    const ac = new AbortController();
    // The short S3 timeout is there to move on to the next source; strict has none.
    const timer = setTimeout(() => ac.abort(), s3Parts(u) && !strict ? S3_FETCH_TIMEOUT_MS : HLS_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch(u, { redirect: 'follow', signal: ac.signal });
      if (!r.ok) throw new Error(`status ${r.status}`);
      return { url: u, text: await readPlaylist(r, ac) };
    } finally {
      clearTimeout(timer);
    }
  };

  // The winning gateway becomes the base for every child URL rewritten below, so it has
  // to be one the BROWSER can read — not merely one we can reach from the server. Racing
  // every gateway picks whichever is fastest, and the direct supernode routinely beats
  // the CDNs while omitting `Access-Control-Allow-Origin`. hls.js then gets CORS-blocked
  // on the variant/segments, dies, and the player falls back to a native <video> src that
  // only Safari can decode. So: race only CORS-capable gateways, and keep the rest as a
  // genuine last resort (playback will likely still fail there, but a manifest beats a 504).
  const corsOk = (u) => !NON_CORS_GATEWAYS.some((g) => u.startsWith(`${g}/`));
  // The S3 sources one at a time, the zone first: racing them would let the bucket
  // beat Bunny and skip its cache.
  const s3Tiers = (from) => (hasS3 ? from.map((h) => [s3Url(h, cidPath)]) : []);
  const rest = candidates.slice(1);
  const tiers = (inBucket
    ? [
      ...s3Tiers(inBucket.host === S3_CDN_HOST ? [S3_CDN_HOST, S3_DIRECT_HOST] : [S3_DIRECT_HOST]),
      candidates.filter(corsOk),                     // gone from S3: race every CORS gateway
      candidates.filter((u) => !corsOk(u)),
    ]
    : [
      corsOk(candidates[0]) ? [candidates[0]] : null,  // hot zone — common, fast path
      ...s3Tiers([S3_CDN_HOST, S3_DIRECT_HOST]),     // left the hotnode? its S3 copy
      rest.filter(corsOk),                             // migrated? race the CORS-capable ones
      candidates.filter((u) => !corsOk(u)),            // last resort: reachable but browser-hostile
    ]
  ).filter((t) => t && t.length && t.every(Boolean));

  // Strict: exactly `u` (as validated above), on its own host. No race, no S3 or IPFS
  // fallback, and its children stay on that host too (childUrl below).
  if (strict) {
    const only = inBucket ? s3Url(inBucket.host, cidPath) : (candidates[0] === upstream ? upstream : null);
    if (!only) return res.status(400).send('bad manifest url');
    tiers.splice(0, tiers.length, [only]);
  }

  let hit;
  for (const tier of tiers) {
    try {
      hit = tier.length === 1
        ? await fetchManifest(tier[0])
        : await Promise.any(tier.map(fetchManifest));
      break;
    } catch (_) { /* tier exhausted — fall through to the next */ }
  }
  if (!hit) {
    // Every gateway failed → the media is genuinely unreachable. Fail FAST (a 504,
    // not a redirect to a hanging origin) so the player surfaces its fatal error and
    // the watch page can show the "no longer available" hint promptly.
    return res.status(504).send('manifest unreachable on all gateways');
  }

  try {
    const base = hit.url.slice(0, hit.url.lastIndexOf('/') + 1);
    const abs = (u) => { try { return new URL(u, base).href; } catch { return u; } };

    // TEMPORARY (2026-09-08) — both BunnyCDN zones are suspended, so the tier-3
    // "reachable but browser-hostile" gateway is winning every race and hls.js gets
    // CORS-blocked on every child of the manifest.
    //
    // When (and ONLY when) the winner is one of those, hand its children back through
    // this server, which does send `Access-Control-Allow-Origin`. That costs us the
    // segment bandwidth, which is why it is conditional rather than always-on: the
    // moment a CORS-capable gateway answers again, children are absolutised straight
    // to the CDN exactly as before and this path goes cold on its own. Nothing to
    // revert when the zones come back.
    const viaSelf = !corsOk(hit.url);
    const flag = `${hasS3 ? '&s3=1' : ''}${strict ? '&strict=1' : ''}`;
    const childUrl = (u) => {
      const a = abs(u);
      const childInBucket = !!s3Parts(a);
      if (!childInBucket && !/^https:\/\/[a-z0-9.-]+\/ipfs\//i.test(a)) return a;
      // Variant playlists come back through here, segments go through /seg
      // (3. above). An S3 child sends CORS, so it never needs /ipfs-proxy.
      if (!viaSelf || childInBucket) {
        if (isPlaylistUrl(a)) return `${SELF_BASE}/hls?u=${encodeURIComponent(a)}${flag}`;
        // Strict: the segment straight from this host, without /seg's choice.
        if (strict) return a;
        return isSegmentUrl(a) ? `${segmentRouteUrl(SELF_BASE, a)}${flag}` : a;
      }
      // A nested playlist goes back through /hls so it gets the same treatment
      // (codec fix + this rewrite) one level down; everything else is bytes.
      return `${SELF_BASE}/${/\.m3u8(\?|$)/i.test(a) ? 'hls' : 'ipfs-proxy'}?u=${encodeURIComponent(a)}${strict ? '&strict=1' : ''}`;
    };

    const fixed = hit.text.split(/\r?\n/).map((line) => {
      const t = line.trim();
      if (t.startsWith('#EXT-X-STREAM-INF')) {
        const m = t.match(/CODECS="([^"]*)"/i);
        if (m && !codecsHaveVideo(m[1])) return line.replace(/,?\s*CODECS="[^"]*"/i, '');
        return line;
      }
      // URI="..." inside a tag (#EXT-X-MEDIA, #EXT-X-KEY, #EXT-X-MAP). Rewritten even
      // when already absolute — an absolute ref on the losing gateway is exactly the
      // thing the browser cannot read.
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/i, (full, u) => `URI="${childUrl(u)}"`);
      }
      // A bare variant/segment reference.
      if (t) return childUrl(t);
      return line;
    }).join('\n');
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'public, max-age=300');
    // Where this playlist really came from, for an embedding page (src/sourceReport.js).
    res.set('X-Snapie-Source', hit.url);
    res.set('Access-Control-Expose-Headers', 'X-Snapie-Source');
    return res.send(fixed);
  } catch (_) {
    return res.redirect(302, hit.url); // rewrite bug, but this manifest was reachable
  }
});

/**
 * GET /seg/<file>?u=<encoded gateway URL of one HLS segment>[&s3=1]
 *
 * Redirects the player to the gateway that can serve this one segment right now
 * (hlsGateways.js: Bunny when it delivers, otherwise ipfs-audio.3speak.tv, or the
 * S3 bucket when the video has a copy there). Only our own CORS gateways and our
 * bucket are accepted, so it is no open redirector. The bytes go straight from the
 * gateway to the player; the decision is cached per segment.
 */
app.get('/seg/:name', async (req, res) => {
  const url = String(req.query.u || '');
  if (!isSegmentUrl(url)) return res.status(400).send('bad segment url');
  let target = url;
  try { target = await routeSegment(url, { s3: req.query.s3 === '1' }); } catch (_) { /* fail open: the original */ }
  res.set('Cache-Control', 'public, max-age=300');
  return res.redirect(302, target);
});

/**
 * GET /ipfs-proxy?u=<encoded IPFS gateway URL>
 *
 * TEMPORARY (2026-09-08). Streams one IPFS object — a segment, a key, an init map —
 * through this server so the browser never has to talk to a gateway that omits
 * `Access-Control-Allow-Origin`. Only ever reached when /hls could not find a
 * CORS-capable gateway (see childUrl there); a healthy CDN bypasses it entirely.
 *
 * Same guard as /hls: an https URL under an /ipfs/ path, fetched only from our own
 * gateways (gatewayCandidates). The path after /ipfs/ is gateway-independent, so if the
 * named gateway fails we can retry the identical object elsewhere — useful right now, with two of four gateways refusing
 * to serve at all.
 *
 * Media only: the answer's Content-Type is always one of ours (ipfsProxyType), never
 * the gateway's, and anything that is not media (a page, a script, an image in SVG) is
 * refused. Every answer also carries `nosniff` and a sandboxing CSP.
 *
 * The body is piped, never buffered: a 2 MB segment must not become 2 MB of heap per
 * concurrent viewer on a box that is already RAM-tight. One answer carries at most
 * IPFS_PROXY_MAX_BYTES.
 */
const IPFS_PROXY_TYPES = {
  ts:   'video/mp2t',
  m4s:  'video/iso.segment',
  mp4:  'video/mp4',
  m4v:  'video/mp4',
  m4a:  'audio/mp4',
  aac:  'audio/aac',
  mp3:  'audio/mpeg',
  m3u8: 'application/vnd.apple.mpegurl',
  vtt:  'text/vtt',
  key:  'application/octet-stream',
};

// For a file whose extension says nothing: gateway types served as they are.
const IPFS_PROXY_MEDIA_TYPES = new Set([
  'video/mp2t', 'video/mp4', 'video/iso.segment', 'video/webm', 'video/quicktime',
  'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/ogg', 'audio/webm', 'audio/wav',
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'application/vnd.apple.mpegurl', 'application/octet-stream',
]);
const IPFS_PROXY_PLAYLIST_ALIASES = new Set(['application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']);

/**
 * The Content-Type /ipfs-proxy answers with for one object, or null to refuse it.
 * The extension decides first: the gateways type by extension and get HLS wrong (a
 * .ts segment comes back as `text/vnd.trolltech.linguist`, Qt Linguist). Without a
 * known extension the gateway's type must be media (video, audio, an image other than
 * SVG, a playlist, plain bytes) and is mapped onto our own list; other media becomes
 * application/octet-stream. Markup and script are refused whatever the file is called.
 */
function ipfsProxyType(pathname, upstreamType) {
  const type = String(upstreamType || '').split(';')[0].trim().toLowerCase();
  if (/html|xml|svg|javascript|ecmascript/.test(type)) return null;
  const ext = (/\.([a-z0-9]+)$/i.exec(pathname) || [])[1]?.toLowerCase();
  if (ext && Object.hasOwn(IPFS_PROXY_TYPES, ext)) return IPFS_PROXY_TYPES[ext];
  if (!type || IPFS_PROXY_MEDIA_TYPES.has(type)) return type || 'application/octet-stream';
  if (IPFS_PROXY_PLAYLIST_ALIASES.has(type)) return 'application/vnd.apple.mpegurl';
  if (/^(video|audio|image)\//.test(type)) return 'application/octet-stream';
  return null;
}

const IPFS_PROXY_HEADER_TIMEOUT_MS = (() => {
  const n = Number(process.env.IPFS_PROXY_HEADER_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 15000;
})();

// The most one /ipfs-proxy answer carries. Real segments are a few MB (1080p at 8 s is
// about 5 MB), so this leaves plenty of room; a bigger file is read in ranges.
const IPFS_PROXY_MAX_BYTES = (() => {
  const n = Number(process.env.IPFS_PROXY_MAX_BYTES);
  return Number.isInteger(n) && n >= 1024 ? n : 32 * 1024 * 1024;
})();

/**
 * The Range header to send upstream for the player's one. A single range (`bytes=a-b`
 * or `bytes=a-`) is passed on with its end pulled in to fit IPFS_PROXY_MAX_BYTES; a
 * media element reads a big file range by range anyway and asks again for the rest.
 * Anything else (several ranges, a suffix) is not passed on: the object then comes back
 * whole, under the same cap.
 */
function ipfsProxyRange(range) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(range || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const last = start + IPFS_PROXY_MAX_BYTES - 1;
  const end = m[2] === '' ? last : Number(m[2]);
  if (!Number.isSafeInteger(last) || end < start) return null;
  return `bytes=${start}-${Math.min(end, last)}`;
}

app.get('/ipfs-proxy', async (req, res) => {
  // On every answer, errors included: never sniffed into something else, and inert
  // (no script, no same-origin access) if opened as a page.
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "sandbox; default-src 'none'");
  const fail = (status, message) => res.status(status).type('text/plain').send(message);

  const upstream = String(req.query.u || '');
  if (!/^https:\/\/[a-z0-9.-]+\/ipfs\//i.test(upstream)) {
    return fail(400, 'bad ipfs url');
  }

  const { candidates: all } = gatewayCandidates(upstream);
  // Strict (from a strict /hls): only the gateway named in u=, never another.
  const candidates = req.query.strict === '1' ? all.filter((u) => u === upstream) : all;
  if (!candidates.length) return fail(400, 'bad ipfs url');
  // Every candidate carries the same path after /ipfs/ (gatewayCandidates).
  const { pathname } = new URL(candidates[0]);

  // Range matters: hls.js issues byte-range requests for #EXT-X-BYTERANGE media and
  // the player seeks with them. Dropping it would turn a seek into a full re-download.
  const range = ipfsProxyRange(req.headers.range);
  let lastStatus = null;

  for (const u of candidates) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), IPFS_PROXY_HEADER_TIMEOUT_MS);
    try {
      const r = await fetch(u, {
        redirect: 'follow',
        signal: ac.signal,
        headers: range ? { Range: range } : undefined,
      });
      // Headers are in — the BODY gets as long as it needs. Aborting mid-stream on a
      // header timeout would truncate big segments on a slow link.
      clearTimeout(timer);

      if (!r.ok && r.status !== 206) { lastStatus = r.status; continue; }

      const type = ipfsProxyType(pathname, r.headers.get('content-type'));
      // Not media here: maybe a gateway's own page, so the next one may still serve it.
      if (!type) { r.body?.cancel().catch(() => {}); lastStatus = 'not media'; continue; }
      // The same bytes on every gateway, so too large here is too large everywhere.
      if (Number(r.headers.get('content-length')) > IPFS_PROXY_MAX_BYTES) {
        r.body?.cancel().catch(() => {});
        return fail(502, 'ipfs-proxy: object too large');
      }

      res.status(r.status);
      for (const h of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      res.set('content-type', type);
      // A CID addresses immutable bytes, so this caches hard — and anything the edge
      // or the browser keeps is bandwidth we do not pay for twice.
      res.set('Cache-Control', 'public, max-age=31536000, immutable');

      if (!r.body) return res.end();
      const body = Readable.fromWeb(r.body);
      // Counts what goes out, for a gateway that sends no length (or a wrong one).
      let sent = 0;
      const cap = new Transform({
        transform(chunk, _enc, done) {
          sent += chunk.length;
          if (sent > IPFS_PROXY_MAX_BYTES) return done(new Error('over IPFS_PROXY_MAX_BYTES'));
          return done(null, chunk);
        },
      });
      // A stalled upstream, an object over the cap or a viewer closing the tab must
      // never take the process down: this is a single-process service.
      const cut = () => {
        body.destroy();
        if (!res.headersSent) res.sendStatus(502); else res.destroy();
      };
      body.on('error', cut);
      cap.on('error', cut);
      res.on('close', () => body.destroy());
      return body.pipe(cap).pipe(res);
    } catch (_) {
      clearTimeout(timer);
      lastStatus = lastStatus ?? 'unreachable';
    }
  }

  return fail(502, `ipfs-proxy: no gateway served this object (${lastStatus ?? 'n/a'})`);
});

/**
 * Convert thumbnail reference to CDN or HTTPS URL
 * Handles: HTTPS URLs (pass-through), IPFS CIDs (conversion), and missing values (fallback)
 */
function convertThumbnailToCdn(thumbnail) {
  // If already a full HTTPS URL, return as-is
  if (thumbnail && thumbnail.startsWith('https://')) {
    return thumbnail;
  }
  
  // If IPFS reference, convert to CDN
  if (thumbnail) {
    const cidPath = thumbnail.startsWith('ipfs://') 
      ? thumbnail.replace('ipfs://', '') 
      : thumbnail;
    return `https://hotipfs-3speak-1.b-cdn.net/ipfs/${cidPath}`;
  }
  
  // Fallback to default thumbnail
  return `https://hotipfs-3speak-1.b-cdn.net/ipfs/${process.env.DEFAULT_THUMBNAIL_CID}`;
}

/**
 * Convert video CID/URL to full CDN manifest URL (for mobile API)
 * Returns ready-to-play HTTPS URL with manifest.m3u8
 */
function convertToCdnUrl(ipfsUrl) {
  const cdnGateway = 'https://hotipfs-3speak-1.b-cdn.net/ipfs';
  
  if (ipfsUrl.startsWith('ipfs://')) {
    const cidPath = ipfsUrl.replace('ipfs://', '');
    // Ensure manifest.m3u8 is included for HLS
    if (!cidPath.includes('manifest.m3u8')) {
      return `${cdnGateway}/${cidPath}/manifest.m3u8`;
    }
    return `${cdnGateway}/${cidPath}`;
  }
  
  // If already a full URL, return as-is
  if (ipfsUrl.startsWith('https://')) {
    return ipfsUrl;
  }
  
  // Plain CID
  return `${cdnGateway}/${ipfsUrl}/manifest.m3u8`;
}

/**
 * Get placeholder video URL based on status
 */
function getPlaceholderVideo(placeholderType) {
  switch (placeholderType?.toLowerCase()) {
    case PLACEHOLDER_TYPE.PROCESSING:
    case 'uploading': // Legacy support
      return transformIPFSUrl(process.env.PLACEHOLDER_PROCESSING_CID);
    
    case PLACEHOLDER_TYPE.FAILED:
      return transformIPFSUrl(process.env.PLACEHOLDER_FAILED_CID);
    
    case PLACEHOLDER_TYPE.DELETED:
      return transformIPFSUrl(process.env.PLACEHOLDER_DELETED_CID);

    case PLACEHOLDER_TYPE.STORY_EXPIRED:
      return process.env.PLACEHOLDER_STORY_EXPIRED_CID
        ? transformIPFSUrl(process.env.PLACEHOLDER_STORY_EXPIRED_CID)
        : `${SELF_BASE}${STORY_EXPIRED_MANIFEST}`;
    
    default:
      return null;
  }
}

/**
 * Where a ready video plays from (issue #54), from the fields the hotnode
 * archiver writes. On the hotnode (`hot`): from there, with its S3 copy as the
 * backup. Not on it (`archived`, or `promoting`, not there yet): from the S3
 * zone. `s3: true` tells /hls and /seg about the S3 copy. No `storage_state`, S3
 * off, or an `s3_url` that is not our bucket and this video's CID: as before.
 */
function storagePlan(video, ipfsUrl) {
  const plain = { urls: getVideoUrls(ipfsUrl), s3: false };
  const state = video.storage_state;
  if (!state || !S3_BUCKET) return plain;
  if (state === 'hot' && !video.s3_url) return plain; // never archived: no S3 copy yet
  const cid = (String(ipfsUrl).match(/^ipfs:\/\/([^/?#]+)/) || [])[1];
  const copy = s3Parts(video.s3_url);
  if (!cid || !copy || copy.cidPath.split('/')[0] !== cid || !['hot', 'archived', 'promoting'].includes(state)) {
    console.warn(`[storage] ${video.owner}/${video.permlink}: storage_state ${state} with s3_url ${video.s3_url}, playing from IPFS`);
    return plain;
  }
  if (state === 'hot') return { ...plain, s3: true };
  const zone = s3Url(S3_CDN_HOST, copy.cidPath);
  return { urls: { primary: zone, fallback1: zone, fallback2: zone, fallback3: zone }, s3: true };
}

// A video an admin banned in Mongo (`banned: true` on its `videos` or `embed-video`
// doc) must not play anywhere: not on 3speak.tv, not in an embed on another site,
// not in the mobile app. Every route resolves its source through the two
// getVideoUrlsFor*Status functions below, so they serve the deleted-video notice
// for it, whatever its status says.
function isBannedVideo(video) {
  return video?.banned === true;
}

function bannedNotice(video) {
  const placeholderUrl = getPlaceholderVideo(PLACEHOLDER_TYPE.DELETED);
  if (!placeholderUrl) {
    return { error: 'Placeholder configuration error', status: video.status };
  }
  return {
    urls: createPlaceholderUrls(placeholderUrl),
    isPlaceholder: true,
    banned: true
  };
}

/**
 * Determine video URLs based on status for legacy collection (videos)
 */
function getVideoUrlsForLegacyStatus(video) {
  if (isBannedVideo(video)) return bannedNotice(video);
  const status = video.status?.toLowerCase() || '';
  
  // Deleted videos - serve deletion notice
  if ([VIDEO_STATUS.DELETE, VIDEO_STATUS.DELETED, VIDEO_STATUS.SELF_DELETED].includes(status)) {
    const placeholderUrl = getPlaceholderVideo(PLACEHOLDER_TYPE.DELETED);
    if (!placeholderUrl) {
      return { error: 'Placeholder configuration error', status: video.status };
    }
    return {
      urls: createPlaceholderUrls(placeholderUrl),
      isPlaceholder: true
    };
  }
  
  // Processing videos - serve processing notice
  if ([VIDEO_STATUS.ENCODING_IPFS, VIDEO_STATUS.IPFS_PINNING, VIDEO_STATUS.UPLOADED].includes(status)) {
    const placeholderUrl = getPlaceholderVideo(PLACEHOLDER_TYPE.PROCESSING);
    if (!placeholderUrl) {
      return { error: 'Placeholder configuration error', status: video.status };
    }
    return {
      urls: createPlaceholderUrls(placeholderUrl),
      isPlaceholder: true
    };
  }
  
  // Failed videos - serve failed notice
  if ([VIDEO_STATUS.ENCODING_FAILED, 'failed'].includes(status)) {
    const placeholderUrl = getPlaceholderVideo(PLACEHOLDER_TYPE.FAILED);
    if (!placeholderUrl) {
      return { error: 'Placeholder configuration error', status: video.status };
    }
    return {
      urls: createPlaceholderUrls(placeholderUrl),
      isPlaceholder: true
    };
  }
  
  // Ready videos - serve actual content
  if ([VIDEO_STATUS.PUBLISH_LATER, VIDEO_STATUS.PUBLISH_MANUAL, VIDEO_STATUS.PUBLISHED, VIDEO_STATUS.SCHEDULED].includes(status)) {
    if (!video.video_v2) {
      return { error: 'Video source not available', status: video.status };
    }
    return {
      ...storagePlan(video, video.video_v2),
      isPlaceholder: false
    };
  }
  
  // Unknown status
  return { error: 'Video source not available', status: video.status };
}

/**
 * Determine video URLs based on status for embed collection (embed-video)
 */
function getVideoUrlsForEmbedStatus(video) {
  if (isBannedVideo(video)) return bannedNotice(video);
  const status = video.status?.toLowerCase() || '';

  // An expired story says so, unless it was deleted outright (that notice wins).
  if (isExpiredStory(video)
      && ![VIDEO_STATUS.DELETE, VIDEO_STATUS.DELETED, VIDEO_STATUS.SELF_DELETED].includes(status)) {
    return {
      urls: createPlaceholderUrls(getPlaceholderVideo(PLACEHOLDER_TYPE.STORY_EXPIRED)),
      isPlaceholder: true
    };
  }
  
  // Published videos with manifest - serve actual content
  if (status === VIDEO_STATUS.PUBLISHED && video.manifest_cid) {
    return {
      ...storagePlan(video, `ipfs://${video.manifest_cid}/manifest.m3u8`),
      isPlaceholder: false
    };
  }
  
  // All other statuses - determine appropriate placeholder
  let placeholderType = null;
  
  if ([VIDEO_STATUS.DELETE, VIDEO_STATUS.DELETED, VIDEO_STATUS.SELF_DELETED].includes(status)) {
    placeholderType = PLACEHOLDER_TYPE.DELETED;
  } else if ([VIDEO_STATUS.ENCODING_IPFS, VIDEO_STATUS.IPFS_PINNING, VIDEO_STATUS.UPLOADED].includes(status)) {
    placeholderType = PLACEHOLDER_TYPE.PROCESSING;
  } else if (status === 'uploading' || status === 'processing' || status === 'finalizing') {
    placeholderType = PLACEHOLDER_TYPE.PROCESSING;
  } else if ([VIDEO_STATUS.ENCODING_FAILED, 'failed'].includes(status)) {
    placeholderType = PLACEHOLDER_TYPE.FAILED;
  }
  
  if (!placeholderType) {
    return { error: 'Video not ready', status: video.status };
  }
  
  const placeholderUrl = getPlaceholderVideo(placeholderType);
  if (!placeholderUrl) {
    return { error: 'Placeholder configuration error', status: video.status };
  }
  
  return {
    urls: createPlaceholderUrls(placeholderUrl),
    isPlaceholder: true
  };
}

// ============================================================================
// API ROUTES
// ============================================================================

/**
 * 3Speak Pro perk (proOwner.js): whether the video's owner is a Pro member, whose
 * videos play without the 3Speak logo. The requested owner IS the video's owner:
 * every lookup in db.js matches it (a broken-owner asset through its hive_author).
 * Started alongside the video lookups so it costs no extra round trip; resolves
 * false on any doubt and never rejects.
 */
function ownerProLookup(owner) {
  return ownerIsPro(db.getDb(), owner);
}

/**
 * GET /api/watch?v=owner/permlink&info=true
 * or GET /api/watch?v=owner/permlink
 * Returns legacy video metadata from videos collection
 * When info=true: minimal JSON for mobile app (cid, thumbnail, views)
 * Without info: full response with fallback URLs for web player
 */
app.get('/api/watch', async (req, res) => {
  try {
    // Parse and validate parameters
    const params = parseVideoParams(req.query.v);
    if (params.error) {
      return res.status(400).json({ error: params.error });
    }
    
    const { owner, permlink } = params;
    const isInfoRequest = req.query.info === 'true';
    // Start the timeline lookup for the requested post NOW, alongside the Mongo
    // lookups, so its Hive round trip hides behind theirs. Almost always the same post
    // the doc points at; when it is not (an asset permlink), it is one cached miss.
    const startedAt = Date.now();
    const earlyTimeline = isInfoRequest ? null : postTimeline(owner, permlink);
    const proLookup = isInfoRequest ? null : ownerProLookup(owner);
    
    // Find video in legacy collection first, then fall back to embed collection
    const legacyVideo = await db.findLegacyVideo(owner, permlink);
    const embedVideo = !legacyVideo ? await db.findEmbedVideo(owner, permlink) : null;
    const video = legacyVideo || embedVideo;
    const isEmbed = !!embedVideo;

    if (!video) {
      // An audio or audio playlist shared as a video link: say where it plays (audioEmbed.js).
      return res.status(404).json({ error: 'Video not found', ...await audioEmbedFields(db.getDb(), owner, permlink) });
    }

    // Determine video URLs based on status and collection type
    const result = isEmbed
      ? getVideoUrlsForEmbedStatus(video)
      : getVideoUrlsForLegacyStatus(video);

    if (result.error) {
      return res.status(404).json({
        error: result.error,
        status: result.status
      });
    }

    // ===== MOBILE API RESPONSE (info=true) =====
    if (isInfoRequest) {
      // /hls races gateways; the raw hot-zone URL 500s once a video leaves it.
      const videoCdn = proxiedManifest(convertToCdnUrl(result.urls.primary), 'hls/manifest.m3u8', result);
      const thumbnailCdn = isEmbed && isExpiredStory(video)
        ? `${SELF_BASE}${STORY_EXPIRED_POSTER}`
        : convertThumbnailToCdn(isEmbed ? video.thumbnail_url : video.thumbnail);

      const response = {
        cid: videoCdn,
        thumbnail: thumbnailCdn,
        views: video.views || 0,
        rotation: result.isPlaceholder ? 0 : rotationOf(video)
      };
      if (isEmbed) Object.assign(response, { short: video.short || false, ...storyFields(video) });

      return res.json(response);
    }

    // ===== WEB PLAYER RESPONSE (full data with fallbacks) =====
    const play = { ...result, strict: strictPlayback(req, result) };
    // Chapters + link toasters from the Hive post. Bounded wait — see timelineFields.
    // Not on a placeholder: those play a stand-in clip, not the creator's video.
    const tlRef = timelinePostRef(video, isEmbed, owner, permlink);
    const [tl, ownerPro] = await Promise.all([
      timelineFields(
        result.isPlaceholder ? null : sameTimeline(tlRef, owner, permlink, earlyTimeline),
        tlRef.author, tlRef.permlink, startedAt
      ),
      proLookup,
    ]);

    if (isEmbed) {
      const thumbnail = isExpiredStory(video)
        ? `${SELF_BASE}${STORY_EXPIRED_POSTER}`
        : (video.thumbnail_url || `${process.env.IPFS_GATEWAY}/${process.env.DEFAULT_THUMBNAIL_CID}`);

      res.json({
        success: true,
        type: 'embed',
        owner: video.owner,
        permlink: video.permlink,
        // The Hive post this asset belongs to (tips link the post, not the asset).
        hivePermlink: video.hive_permlink || null,
        title: video.originalFilename || `${video.owner}/${video.permlink}`,
        status: video.status,
        isPlaceholder: result.isPlaceholder,
        // Says why the notice plays, so 3speak.tv can show "not available" instead.
        ...(result.banned ? { banned: true } : {}),
        strict: play.strict, // from the assigned source only (strictPlayback)
        // 3Speak Pro owner: the player shows no 3Speak logo (proOwner.js).
        ownerPro,
        // Degrees clockwise the player turns the picture (rotation.js). Never the notice's.
        rotation: result.isPlaceholder ? 0 : rotationOf(video),
        videoUrl: proxiedManifest(result.urls.primary, 'hls', play),
        // /hls races every gateway internally, so the player needs no separate fallback
        // chain. Equal fallbacks make the SDK drop them (it skips any === videoUrl) and
        // fire its fatal error promptly once the single /hls source is exhausted — that's
        // what drives the watch page's "no longer available" hint.
        videoUrlFallback1: proxiedManifest(result.urls.primary, 'hls', play),
        videoUrlFallback2: proxiedManifest(result.urls.primary, 'hls', play),
        videoUrlFallback3: proxiedManifest(result.urls.primary, 'hls', play),
        thumbnail: thumbnail,
        duration: video.duration || 0,
        views: video.views || 0,
        short: video.short || false,
        createdAt: video.createdAt,
        updatedAt: video.updatedAt,
        encodingProgress: video.encodingProgress || 0,
        ...storyFields(video),
        ...tl
      });
    } else {
      res.json({
        success: true,
        type: 'legacy',
        owner: video.owner,
        permlink: video.permlink,
        title: video.title || 'Untitled Video',
        description: video.description || '',
        status: video.status,
        isPlaceholder: result.isPlaceholder,
        // Says why the notice plays, so 3speak.tv can show "not available" instead.
        ...(result.banned ? { banned: true } : {}),
        strict: play.strict, // from the assigned source only (strictPlayback)
        // 3Speak Pro owner: the player shows no 3Speak logo (proOwner.js).
        ownerPro,
        // Degrees clockwise the player turns the picture (rotation.js). Never the notice's.
        rotation: result.isPlaceholder ? 0 : rotationOf(video),
        thumbnail: video.thumbnail
          ? transformIPFSUrl(video.thumbnail)
          : `${process.env.IPFS_GATEWAY}/${process.env.DEFAULT_THUMBNAIL_CID}`,
        videoUrl: proxiedManifest(result.urls.primary, 'hls', play),
        // /hls races every gateway internally, so the player needs no separate fallback
        // chain. Equal fallbacks make the SDK drop them (it skips any === videoUrl) and
        // fire its fatal error promptly once the single /hls source is exhausted — that's
        // what drives the watch page's "no longer available" hint.
        videoUrlFallback1: proxiedManifest(result.urls.primary, 'hls', play),
        videoUrlFallback2: proxiedManifest(result.urls.primary, 'hls', play),
        videoUrlFallback3: proxiedManifest(result.urls.primary, 'hls', play),
        duration: video.duration || 0,
        views: video.views || 0,
        tags: video.tags_v2 || video.tags || [],
        ...tl
      });
    }
    
  } catch (error) {
    console.error('Error fetching legacy video:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/embed?v=owner/permlink&info=true
 * or GET /api/embed?v=owner/permlink
 * Returns embed video metadata from embed-video collection
 * When info=true: minimal JSON for mobile app (cid, thumbnail, short, views)
 * Without info: full response with fallback URLs for web player
 */
app.get('/api/embed', async (req, res) => {
  try {
    // Parse and validate parameters
    const params = parseVideoParams(req.query.v);
    if (params.error) {
      return res.status(400).json({ error: params.error });
    }
    
    const { owner, permlink } = params;
    const isInfoRequest = req.query.info === 'true';
    // Alongside the Mongo lookup, as in /api/watch.
    const startedAt = Date.now();
    const earlyTimeline = isInfoRequest ? null : postTimeline(owner, permlink);
    const proLookup = isInfoRequest ? null : ownerProLookup(owner);
    
    // Find video in embed collection
    const video = await db.findEmbedVideo(owner, permlink);
    
    if (!video) {
      return res.status(404).json({ error: 'Video not found', ...await audioEmbedFields(db.getDb(), owner, permlink) });
    }
    
    // Determine video URLs based on status
    const result = getVideoUrlsForEmbedStatus(video);
    
    if (result.error) {
      return res.status(404).json({ 
        error: result.error,
        status: result.status 
      });
    }
    
    // ===== MOBILE API RESPONSE (info=true) =====
    if (isInfoRequest) {
      // /hls races gateways; the raw hot-zone URL 500s once a video leaves it.
      const videoCdn = proxiedManifest(convertToCdnUrl(result.urls.primary), 'hls/manifest.m3u8', result);
      const thumbnailCdn = isExpiredStory(video)
        ? `${SELF_BASE}${STORY_EXPIRED_POSTER}`
        : convertThumbnailToCdn(video.thumbnail_url);
      
      return res.json({
        cid: videoCdn,
        thumbnail: thumbnailCdn,
        short: video.short || false,
        views: video.views || 0,
        rotation: result.isPlaceholder ? 0 : rotationOf(video),
        ...storyFields(video)
      });
    }
    
    // ===== WEB PLAYER RESPONSE (full data with fallbacks) =====
    const play = { ...result, strict: strictPlayback(req, result) };
    const thumbnail = isExpiredStory(video)
      ? `${SELF_BASE}${STORY_EXPIRED_POSTER}`
      : (video.thumbnail_url || `${process.env.IPFS_GATEWAY}/${process.env.DEFAULT_THUMBNAIL_CID}`);

    // A finished video's player metadata is effectively immutable — the URLs are
    // content-addressed IPFS (Qm…/manifest.m3u8) and owner/permlink never change.
    // Let the browser serve repeats from cache so the player SDK + the view /
    // watch-duration resolvers don't each re-hit this per navigation or reload.
    // Placeholders / still-encoding videos DO change (status, progress) → no cache.
    const cacheable = !result.isPlaceholder
      && String(video.status || '').toLowerCase() === 'published';

    // Chapters + link toasters, bounded wait (timelineFields). Fine to cache for the
    // same five minutes as the rest: the server-side cache is five minutes as well, and
    // a response cached while the lookup was still pending only sends the player to
    // /api/timeline for it.
    const tlRef = timelinePostRef(video, true, owner, permlink);
    const [tl, ownerPro] = await Promise.all([
      timelineFields(
        result.isPlaceholder ? null : sameTimeline(tlRef, owner, permlink, earlyTimeline),
        tlRef.author, tlRef.permlink, startedAt
      ),
      proLookup,
    ]);

    // A live story must not be cached past its expiry, or the embed keeps playing it.
    const storyLeft = storyExpiresAt(video) ? Math.floor((storyExpiresAt(video) - Date.now()) / 1000) : null;
    const maxAge = storyLeft == null ? 300 : Math.min(300, storyLeft);
    res.set('Cache-Control', cacheable && maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store');

    res.json({
      success: true,
      type: 'embed',
      owner: video.owner,
      permlink: video.permlink,
      // The Hive post this asset belongs to (tips link the post, not the asset).
      hivePermlink: video.hive_permlink || null,
      title: video.originalFilename || `${video.owner}/${video.permlink}`,
      status: video.status,
      isPlaceholder: result.isPlaceholder,
      // Says why the notice plays, so 3speak.tv can show "not available" instead.
      ...(result.banned ? { banned: true } : {}),
      strict: play.strict, // from the assigned source only (strictPlayback)
      // 3Speak Pro owner: the player shows no 3Speak logo (proOwner.js).
      ownerPro,
      // Degrees clockwise the player turns the picture (rotation.js). Never the notice's.
      rotation: result.isPlaceholder ? 0 : rotationOf(video),
      videoUrl: proxiedManifest(result.urls.primary, 'hls', play),
      // /hls races every gateway internally, so equal fallbacks make the SDK drop its
      // separate chain and fire its fatal error promptly — see the /api/watch blocks.
      videoUrlFallback1: proxiedManifest(result.urls.primary, 'hls', play),
      videoUrlFallback2: proxiedManifest(result.urls.primary, 'hls', play),
      videoUrlFallback3: proxiedManifest(result.urls.primary, 'hls', play),
      thumbnail: thumbnail,
      duration: video.duration || 0,
      views: video.views || 0,
      short: video.short || false,
      createdAt: video.createdAt,
      updatedAt: video.updatedAt,
      encodingProgress: video.encodingProgress || 0,
      ...storyFields(video),
      ...tl
    });
    
  } catch (error) {
    console.error('Error fetching embed video:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Whether a playlist item plays, by the same status rules as /api/watch: null for no
 * video yet, a failed or deleted one (placeholders included) or an expired story;
 * else { thumbnail } for the list.
 */
function playlistItemPlayable(video, isEmbed) {
  const r = isEmbed ? getVideoUrlsForEmbedStatus(video) : getVideoUrlsForLegacyStatus(video);
  if (!r || r.error || r.isPlaceholder) return null;
  if (isEmbed && isExpiredStory(video)) return null;
  const thumbnail = isEmbed ? video.thumbnail_url : (video.thumbnail && transformIPFSUrl(video.thumbnail));
  return { thumbnail: thumbnail || null };
}

/**
 * An audio item of a playlist plays in this player too (src/playlistAudio.js), with no
 * /api/watch of its own, so it carries its owner's Pro status here: `ownerPro`, as on
 * a video (proOwner.js). One query for all of them; false on any doubt.
 */
async function withAudioOwnerPro(list) {
  const audioOwner = (item) => String(item.v || '').split('/')[0].toLowerCase();
  const audio = list.items.filter((item) => item.kind === 'audio');
  if (!audio.length) return list;
  const pro = await proOwners(db.getDb(), audio.map(audioOwner));
  return {
    ...list,
    items: list.items.map((item) => (item.kind === 'audio' ? { ...item, ownerPro: pro.has(audioOwner(item)) } : item)),
  };
}

/**
 * GET /api/playlist?v=owner/<playlist id>
 * The videos of a public playlist, in order, for the player's playlist mode
 * (src/playlist.js): { id, owner, name, items: [{ v, title, thumbnail, duration }] }.
 * Each item's `v` is what /api/watch takes. 404 when there is no such public playlist
 * or none of its videos plays. See videoPlaylist.js.
 */
app.get('/api/playlist', async (req, res) => {
  const params = parseVideoParams(req.query.v);
  if (params.error) {
    return res.status(400).json({ error: params.error });
  }
  try {
    const list = await videoPlaylist(db.getDb(), params.owner, params.permlink, playlistItemPlayable);
    if (!list) {
      return res.status(404).json({ error: 'Playlist not found' });
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.json(await withAudioOwnerPro(list));
  } catch (error) {
    console.error('Error fetching playlist:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/timeline?post=author/permlink
 * The creator timeline (chapters + link toasters) of a Hive post, sanitised.
 * Asked by the player only when /api/watch or /api/embed went out before the Hive
 * lookup finished (`timelinePending`). Waits for the lookup (bounded by its own
 * 4 s timeout) and answers { timeline } — null when the post has none.
 */
app.get('/api/timeline', async (req, res) => {
  const [author, permlink] = String(req.query.post || '').split('/');
  if (!isHiveAccount(author) || !isHivePermlink(permlink)) {
    return res.status(400).json({ error: 'Invalid post. Expected: author/permlink' });
  }
  try {
    const r = await postTimeline(author, permlink);
    res.set('Cache-Control', r.ok ? 'public, max-age=300' : 'no-store');
    res.json({ timeline: r.timeline || null });
  } catch (error) {
    console.error('Error fetching timeline:', error);
    res.set('Cache-Control', 'no-store');
    res.json({ timeline: null });
  }
});

/**
 * POST /api/view
 * Increment view count only for published/ready videos (not placeholders)
 * Body: { owner, permlink, type: 'legacy' | 'embed' }, all plain strings
 */
const VIEW_ID_RE = /^[a-z0-9._-]{1,255}$/i;
app.post('/api/view', async (req, res) => {
  try {
    // body-parser 2 leaves req.body undefined when the request has no body.
    const body = req.body || {};
    const missing = (v) => v === undefined || v === null || v === '';
    if (missing(body.owner) || missing(body.permlink) || missing(body.type)) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    // Plain strings only. These go straight into Mongo filters, and a JSON (or
    // extended form) body can carry an object such as { "$gt": "" } in their place.
    const owner = typeof body.owner === 'string' ? body.owner.trim() : '';
    const permlink = typeof body.permlink === 'string' ? body.permlink.trim() : '';
    const type = typeof body.type === 'string' ? body.type : '';
    if (!VIEW_ID_RE.test(owner) || !VIEW_ID_RE.test(permlink)) {
      return res.status(400).json({ error: 'Invalid owner/permlink' });
    }
    
    let video = null;
    let success = false;
    
    // Fetch video to check status before incrementing views
    if (type === 'legacy') {
      video = await db.findLegacyVideo(owner, permlink);
    } else if (type === 'embed') {
      video = await db.findEmbedVideo(owner, permlink);
    } else {
      return res.status(400).json({ error: 'Invalid type. Must be "legacy" or "embed"' });
    }
    
    if (!video) {
      return res.status(404).json({ error: 'Video not found' });
    }
    
    // Check if video is in a "ready" status (not a placeholder)
    const status = video.status?.toLowerCase() || '';
    const isReadyStatus = [
      VIDEO_STATUS.PUBLISHED,
      VIDEO_STATUS.SCHEDULED,
      VIDEO_STATUS.PUBLISH_LATER,
      VIDEO_STATUS.PUBLISH_MANUAL
    ].includes(status);
    
    // Only increment views for ready/published videos, not placeholders. An expired
    // story plays the expiry clip and a banned video the deleted notice, so both are
    // placeholders too.
    if (isReadyStatus && !isExpiredStory(video) && !isBannedVideo(video)) {
      if (type === 'legacy') {
        success = await db.incrementLegacyViews(owner, permlink);
      } else {
        success = await db.incrementEmbedViews(owner, permlink);
        // Also log a per-event row (with viewer IP) so embed views can be
        // de-duplicated by IP later, matching the legacy `views` collection.
        const userIP = clientIp(req);
        const userAgent = String(req.headers['user-agent'] || '').slice(0, 400);
        try {
          await db.logEmbedView(owner, permlink, userIP, userAgent);
        } catch (logErr) {
          // Never fail the view request because the per-event log failed.
          console.error('Error logging embed view event:', logErr);
        }
      }
      res.json({ success: success, counted: true });
    } else {
      // Don't count views for placeholders (deleted/processing/failed)
      res.json({ success: false, counted: false, reason: 'Video not in published state' });
    }
    
  } catch (error) {
    console.error('Error incrementing views:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/duration
 * Self-healing: fill in the duration of an embed video that has NONE yet, from the
 * player's reading. A stored duration is never changed here (see
 * db.updateEmbedDuration): the request is unauthenticated, and the stored length is
 * what feeds, cards and the watch tracker rely on.
 * Body: { owner, permlink, duration } → { success } (true when one was filled in)
 */
app.post('/api/duration', async (req, res) => {
  try {
    const { owner, permlink, duration } = req.body || {};
    const isValidId = (v) =>
      typeof v === 'string' &&
      v.trim().length > 0 &&
      /^[a-z0-9._-]+$/i.test(v);

    if (!isValidId(owner) || !isValidId(permlink) || !Number.isFinite(duration) || duration <= 0 || duration >= 86400) {
      return res.status(400).json({ error: 'Missing or invalid fields' });
    }

    const success = await db.updateEmbedDuration(owner, permlink, Math.round(duration));
    res.json({ success });
  } catch (error) {
    console.error('Error updating duration:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Watch-duration heartbeat tracking (server-measured, anti-forge).
 * POST /api/watch/start → open a measured session
 * POST /api/watch/beat  → heartbeat; upserts one row in `view-durations`
 * Does NOT touch the `views` counter — that's POST /api/view.
 */
app.post('/api/watch/start', watchTracking.watchStart);
app.post('/api/watch/beat', watchTracking.watchBeat);
// GET /api/share/ticket?v=owner/permlink&s=sharer: a short-lived ticket the
// 3speak.tv watch page hands to /api/watch/start for a share link (shareViews.js).
app.get('/api/share/ticket', shareViews.shareTicket);
// GET /api/heatmap?v=owner/permlink — aggregate timeline-coverage buckets for a
// "most replayed" heatmap above the scrubber.
app.get('/api/heatmap', watchTracking.getHeatmap);

// GET /api/stream?v=<id> — resolve a `?v=` that has no video entry to a live
// OpenPods stream. Probes each configured endpoint for a standalone room
// matching the id (the raw value or its last path segment, so both a bare
// room name and an "owner/room" form work). Returns the endpoint's api + lk
// so the browser connects to the right LiveKit server and mints its own guest
// token there (keeping the real viewer IP).
app.get('/api/stream', async (req, res) => {
  const raw = (req.query.v || req.query.room || '').toString().trim();
  if (!raw) return res.status(400).json({ found: false, error: 'missing v' });

  const candidates = [...new Set([raw, raw.split('/').pop()].filter(Boolean))];
  const liveByEndpoint = [];

  for (const ep of STREAM_ENDPOINTS) {
    // Pull the endpoint's live standalone streams once (cheap, no-store).
    const streamsRes = await fetchJsonWithTimeout(`${ep.api}/streams`);
    const liveStreams = Array.isArray(streamsRes.data) ? streamsRes.data : [];
    liveByEndpoint.push({ ep, liveStreams });

    for (const roomName of candidates) {
      const roomRes = await fetchJsonWithTimeout(`${ep.api}/rooms/${encodeURIComponent(roomName)}`);
      const room = roomRes.ok ? roomRes.data : null;
      if (!room || room.mode !== 'standalone') continue;

      const liveMatch = liveStreams.find((s) => s.name === roomName);
      return res.json({
        found: true,
        live: !!(liveMatch && liveMatch.live),
        roomName,
        api: ep.api,
        lk: ep.lk,
        host: room.host || (liveMatch && liveMatch.host) || null,
        title: room.title || room.post?.title || (liveMatch && liveMatch.title) || '',
        thumbnail: room.backgroundImage || room.post?.thumbnail || (liveMatch && liveMatch.thumbnail) || '',
        // A free host streaming straight from OBS: no studio burned the 3Speak
        // mark into the picture, so the player draws it (src/live.js).
        watermark: !!(room.headless && room.watermark),
      });
    }
  }

  // No live room. If the id is a stream POST (a Hive post whose json_metadata
  // marks it video.live) whose room is gone, it's an ended stream — tell the
  // client so it says "already ended" rather than "video not found".
  const authorPermlink = raw.includes('/') ? raw : null;
  if (authorPermlink) {
    const [author, permlink] = authorPermlink.split('/');
    const post = author && permlink ? await streamPostInfo(author, permlink) : null;
    if (post) {
      // The post's room ended, but the same host went live again shortly
      // after it (OBS restarted into a new room, whose own post Hive refused:
      // one root post per 5 minutes). That is the stream this post is about.
      const next = post.created ? newerStreamOfHost(liveByEndpoint, author, post.created) : null;
      if (next) {
        const roomRes = await fetchJsonWithTimeout(`${next.ep.api}/rooms/${encodeURIComponent(next.stream.name)}`);
        const room = roomRes.ok ? roomRes.data : null;
        if (room && room.mode === 'standalone') {
          return res.json({
            found: true,
            live: true,
            roomName: next.stream.name,
            api: next.ep.api,
            lk: next.ep.lk,
            host: author,
            title: room.title || room.post?.title || next.stream.title || '',
            thumbnail: room.backgroundImage || room.post?.thumbnail || next.stream.thumbnail || '',
            watermark: !!(room.headless && room.watermark),
            continuedFrom: permlink,
          });
        }
      }
      return res.status(404).json({ found: false, endedStream: true });
    }
  }

  return res.status(404).json({ found: false });
});

// Serve landing page for root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'landing.html'));
});

// Serve the mobile debug helper page directly
app.get('/debug-mobile.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'debug-mobile.html'));
});

// Serve frontend for /watch, /embed and /play routes.
// /play is the "play without counting a view" entry point (playground): the
// client detects the /play path and skips the view increment, but still tracks
// watch duration. Use ?type=legacy for legacy videos (default: embed).
app.get(['/watch', '/embed', '/play'], (req, res) => {
  const videoParam = req.query.v;
  // A live OpenPods session is addressed by room, not by a video permlink.
  const liveParam = req.query.live || req.query.room;

  // If neither a video nor a live session is specified, go to the landing page.
  if (!videoParam && !liveParam) {
    return res.redirect('/');
  }

  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// Serve static files from dist folder (after specific routes)
app.use(express.static(path.join(__dirname, 'dist')));

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Start server
async function startServer() {
  try {
    // Connect to MongoDB
    await db.connect();

    // Daily: delete year-old watch statistics, clear year-old view IP hashes.
    retention.start();

    // Start Express server
    app.listen(PORT, () => {
      console.log(`✓ Server running on http://localhost:${PORT}`);
      console.log(`  - Legacy videos: http://localhost:${PORT}/watch?v=owner/permlink`);
      console.log(`  - Embed videos: http://localhost:${PORT}/embed?v=owner/permlink`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  console.log('\nShutting down gracefully...');
  await db.close();
  process.exit(0);
});

// Start the server
startServer();
