/**
 * Plays on without a quality (rendition) the browser could not decode.
 *
 * Chrome's hardware decoder refuses some streams that every software decoder plays.
 * Seen in the wild: 720p renditions from VAAPI encoders carry H.264 level_idc 4, a
 * level that does not exist. The video plays fine until VHS switches to that quality,
 * then the element stops with MEDIA_ERR_DECODE. The element cannot recover from that by
 * itself, but a reload that leaves the failing quality out plays on from the same second
 * in the qualities that work.
 *
 * Qualities are recognised by height and bandwidth, so a reload (which builds fresh VHS
 * playlist objects and may come back through another gateway) still matches.
 */

export const MAX_DECODE_RETRIES = 3;

/** "720p@3500000" for a VHS playlist or a videojs quality level; null when it says nothing. */
export function renditionKey(rendition) {
  if (!rendition) return null;
  if (rendition.attributes) {
    const res = rendition.attributes.RESOLUTION;
    const bandwidth = rendition.attributes.BANDWIDTH;
    if (!res && !bandwidth) return null;
    return `${(res && res.height) || 0}p@${bandwidth || 0}`;
  }
  if (rendition.height || rendition.bitrate) return `${rendition.height || 0}p@${rendition.bitrate || 0}`;
  return null;
}

export function createRenditionGuard(maxRetries = MAX_DECODE_RETRIES) {
  const left = new Set();
  let retries = 0;

  const guard = {
    /** A new video: every quality is allowed again. */
    reset() {
      left.clear();
      retries = 0;
    },

    has(key) {
      return !!key && left.has(key);
    },

    get size() {
      return left.size;
    },

    /**
     * Leaves `key` out, but only while another quality remains to play and the retry
     * budget lasts. false = nothing to fall back to, the caller shows its error instead.
     */
    exclude(key, allKeys) {
      if (!key || left.has(key) || retries >= maxRetries) return false;
      const remaining = (allKeys || []).filter((k) => k && k !== key && !left.has(k));
      if (!remaining.length) return false;
      left.add(key);
      retries += 1;
      return true;
    },

    /** Marks the left-out playlists disabled: VHS's selectors never pick a disabled one. */
    apply(main) {
      const playlists = (main && main.playlists) || [];
      for (const playlist of playlists) {
        if (left.has(renditionKey(playlist))) playlist.disabled = true;
      }
    },

    /**
     * Wraps vhs.selectPlaylist once per VHS handler. VHS makes its FIRST pick through it as
     * soon as the main playlist has loaded, before any quality level exists, so this is the
     * only hook early enough to keep a left-out quality from being picked first.
     */
    guardSelector(vhs) {
      if (!vhs || vhs.renditionGuarded_ || typeof vhs.selectPlaylist !== 'function') return false;
      const original = vhs.selectPlaylist;
      vhs.selectPlaylist = function guardedSelectPlaylist(...args) {
        guard.apply(vhs.playlists && vhs.playlists.main);
        return original.apply(this, args);
      };
      vhs.renditionGuarded_ = true;
      return true;
    },
  };
  return guard;
}

/**
 * The sources to load again: the one that was playing first, then the rest of the chain,
 * so the reload lands where playback was rather than on a source that already failed.
 */
export function reloadSources(current, all) {
  const list = Array.isArray(all) ? all.filter((s) => s && s.src) : [];
  if (!current || !current.src) return list;
  return [current, ...list.filter((s) => s.src !== current.src)];
}

/** The first backup URL that differs from the main one (the API sends videoUrlFallback1-3). */
export function fallbackUrl(videoData) {
  if (!videoData) return null;
  if (videoData.videoUrlFallback) return videoData.videoUrlFallback;
  const urls = [videoData.videoUrlFallback1, videoData.videoUrlFallback2, videoData.videoUrlFallback3];
  return urls.find((u) => u && u !== videoData.videoUrl) || null;
}
