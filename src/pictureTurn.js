/**
 * Turns the picture for a creator who said in 3Speak's edit window that their video
 * lies on its side (`rotation` from the API: 0, 90, 180 or 270 degrees clockwise).
 * CSS only: the controls, captions and overlays around the picture stay upright.
 *
 * A sponsor spot is stitched into the same stream and is NOT on its side, so the turn
 * stops for as long as one is on screen.
 *
 * @param {object}   opts
 * @param {Element}  opts.box       the player element; the picture is fitted into it
 * @param {Function} opts.inSpot    () => is a sponsor spot on screen right now?
 * @param {Function} opts.onChange  the picture's shape on screen changed
 */
export function createPictureTurn({ box, inSpot, onChange }) {
  let rotation = 0; // what the creator asked for
  let shown = 0;    // what is on screen
  let raf = 0;

  // A quarter turn swaps the sides: the picture is laid out in a box as wide as the
  // player is high, then turned into place. CSS has no unit for that, so it is measured.
  function measure() {
    if (!shown) return;
    const quarter = shown % 180 !== 0;
    box.style.setProperty('--turn-w', `${quarter ? box.clientHeight : box.clientWidth}px`);
    box.style.setProperty('--turn-h', `${quarter ? box.clientWidth : box.clientHeight}px`);
  }

  function update() {
    const next = rotation && !inSpot() ? rotation : 0;
    if (next === shown) return;
    shown = next;
    box.classList.toggle('vjs-picture-turned', !!shown);
    box.style.setProperty('--turn', `${shown}deg`);
    measure();
    onChange();
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  if (observer) observer.observe(box);

  return {
    set(degrees) {
      rotation = [90, 180, 270].includes(degrees) ? degrees : 0;
      update();
    },
    update,
    /** Every frame while `playing()`: timeupdate alone shows a cut up to 250 ms late. */
    follow(playing) {
      if (!rotation || raf) return;
      const tick = () => {
        raf = 0;
        update();
        if (rotation && playing()) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    },
    /** The creator's turn, spot or not: for what is not part of the stream. */
    get rotation() { return rotation; },
    /** Do width and height trade places on screen right now? */
    get quarter() { return shown % 180 !== 0; },
    destroy() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (observer) observer.disconnect();
    },
  };
}
