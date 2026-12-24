/**
 * The turn a creator gave their video in 3Speak's edit window: how many degrees
 * clockwise the player turns the picture. The file itself is never touched.
 *
 * Stored on the video's row as `rotation` plus `rotation_media`, the file it was set
 * for. A replaced file has its own picture, so the turn no longer counts for it.
 *
 * 🚨 The checker writes both fields: keep in lockstep with its utils/videoRotation.js.
 */
const ROTATIONS = [0, 90, 180, 270];

/** Degrees clockwise the picture of this row is turned: 0, 90, 180 or 270. */
function rotationOf(video) {
  const media = (video && (video.manifest_cid || video.video_v2)) || null;
  if (!media || video.rotation_media !== media) return 0;
  return ROTATIONS.includes(video.rotation) ? video.rotation : 0;
}

module.exports = { ROTATIONS, rotationOf };
