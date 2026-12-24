// A video its creator turned in 3Speak's edit window (`rotation` from the API).
import './_helpers/mocks.js';
import { describe, it, expect, afterEach } from 'vitest';
import { boot, cleanup, posted, hub, videoFixture } from './_helpers/boot.js';

afterEach(() => cleanup());

const shape = (player, w, h) => { player.s.videoWidth = w; player.s.videoHeight = h; };
const turned = (player) => player.el().classList.contains('vjs-picture-turned');

describe('a turned video', () => {
  it('a portrait file turned a quarter is a landscape picture, for the page and for the host', async () => {
    const { player, parent } = await boot({ url: '/watch?v=badadib/xyz', video: videoFixture({ rotation: 270 }) });
    shape(player, 720, 1280);
    player.trigger('loadedmetadata');
    expect(turned(player)).toBe(true);
    expect(player.aspectRatio).toHaveBeenLastCalledWith('1280:720');
    expect(player.el().classList.contains('vertical-video')).toBe(false);
    expect(posted(parent, '3speak-player-ready').at(-1)).toMatchObject({ width: 1280, height: 720, orientation: 'horizontal', isVertical: false });
    expect(hub.scrub.setRotation).toHaveBeenLastCalledWith(270);
  });

  it('upside down keeps its shape', async () => {
    const { player } = await boot({ url: '/watch?v=badadib/xyz', video: videoFixture({ rotation: 180 }) });
    shape(player, 1280, 720);
    player.trigger('loadedmetadata');
    expect(turned(player)).toBe(true);
    expect(player.aspectRatio).toHaveBeenLastCalledWith('1280:720');
  });

  it('a spot inside it is shown as it is, and reported with its own shape', async () => {
    const { player, parent, ab } = await boot({ video: videoFixture({ rotation: 90 }) });
    shape(player, 720, 1280);
    player.trigger('loadedmetadata');
    ab.resolved = true;
    ab.isInside.mockImplementation((t) => t >= 10 && t < 25);
    player.s.currentTime = 12;
    player.trigger('resize'); // same frame size: only the turn says it changed
    expect(turned(player)).toBe(false);
    expect(posted(parent, '3speak-player-ready').at(-1)).toMatchObject({ orientation: 'vertical', ad: true });
    player.s.currentTime = 30;
    player.trigger('resize');
    expect(turned(player)).toBe(true);
    expect(posted(parent, '3speak-player-ready').at(-1)).toMatchObject({ orientation: 'horizontal', ad: false });
  });

  it('never opens Picture-in-Picture, which would show it on its side', async () => {
    const { player } = await boot({ video: videoFixture({ rotation: 90 }) });
    expect(player.disablePictureInPicture).toHaveBeenLastCalledWith(true);
  });

  it('fills the page instead of the system player, but not inside an iframe', async () => {
    const page = await boot({ iframe: false, video: videoFixture({ rotation: 90 }) });
    expect(page.player.options_.preferFullWindow).toBe(true);
    cleanup();
    const framed = await boot({ video: videoFixture({ rotation: 90 }) });
    expect(framed.player.options_.preferFullWindow).toBe(false);
  });
});

describe('any other video', () => {
  it('stays as it is, also when the API says nothing about a turn', async () => {
    const { player } = await boot({ video: videoFixture() });
    shape(player, 720, 1280);
    player.trigger('loadedmetadata');
    expect(turned(player)).toBe(false);
    expect(player.el().classList.contains('vertical-video')).toBe(true);
    expect(player.disablePictureInPicture).toHaveBeenLastCalledWith(false);
  });
});
