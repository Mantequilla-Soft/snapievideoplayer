/**
 * Start a video at a second of it.
 *
 *   ?v=owner/permlink&t=59       for whoever writes the whole address
 *   ?v=owner/permlink--t59       for links that go through a Hive site: PeakD and
 *                                Ecency build their own player address from the
 *                                `v` of a link and drop everything after it
 *
 * 3Speak's own permlinks never end in `--t<number>`.
 */
const IN_VIDEO = /^([^/]+\/.+)--t(\d{1,6})$/;

/** `v` and `t` of the address as { video, start }: the plain id and whole seconds (0 = from the beginning). */
export function splitStart(v, t) {
  const m = IN_VIDEO.exec(v || '');
  const given = /^(\d{1,6})s?$/.exec(String(t || '').trim());
  return { video: m ? m[1] : v, start: Number(given ? given[1] : m ? m[2] : 0) };
}

/**
 * Moves the playhead there once the video's length is known, and again if the player
 * falls back to another source before anything played. `t` counts the creator's own
 * seconds, so with a sponsor spot stitched in it waits to learn where that was cut.
 */
export function createStartAt(player, adBreak) {
  let at = 0;
  let moved = false;

  const go = () => {
    // Played past it meanwhile: leave the viewer where they are.
    if (!at || player.currentTime() > at) return;
    const length = adBreak.contentDuration(player.duration());
    if (Number.isFinite(length) && at >= length - 1) { at = 0; return; }
    player.currentTime(adBreak.playerTimeFor(at));
    moved = true;
  };

  player.on('loadedmetadata', () => {
    if (!at) return;
    if (adBreak.info && !adBreak.resolved) adBreak.resolve().then(go, go);
    else go();
  });
  player.on('playing', () => { if (moved) at = 0; });

  return { set(seconds) { at = seconds; moved = false; } };
}
