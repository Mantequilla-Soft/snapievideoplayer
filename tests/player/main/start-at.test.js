// ?t= and ?v=…--t59: the player starts at that second (src/startAt.js).
import './_helpers/mocks.js';
import { describe, it, expect, afterEach } from 'vitest';
import { boot, cleanup, flush, calls, videoFixture } from './_helpers/boot.js';

afterEach(cleanup);

const ready = async (opts) => {
  const r = await boot(opts);
  r.player.s.duration = 120;
  r.player.trigger('loadedmetadata');
  await flush();
  return r;
};

describe('starting at a second', () => {
  it('asks for the plain video and moves there before it plays', async () => {
    const { player, fetch } = await ready({ url: '/watch?v=badadib/xyz--t59' });
    expect(calls(fetch, '/api/watch')[0][0]).toBe('/api/watch?v=badadib/xyz');
    expect(player.s.currentTime).toBe(59);
    expect(player.s.paused).toBe(true);
  });

  it('?t= does the same', async () => {
    expect((await ready({ url: '/embed?v=badadib/xyz&t=30' })).player.s.currentTime).toBe(30);
  });

  it('without one it starts at the beginning', async () => {
    expect((await ready()).player.s.currentTime).toBe(0);
  });

  it('a second past the end is ignored', async () => {
    expect((await ready({ url: '/embed?v=badadib/xyz&t=500' })).player.s.currentTime).toBe(0);
  });

  it('a "video was deleted" notice plays from its start', async () => {
    const { player } = await ready({ url: '/embed?v=badadib/xyz&t=30', video: videoFixture({ isPlaceholder: true }) });
    expect(player.s.currentTime).toBe(0);
  });

  it('counts the creator\'s seconds when a sponsor spot is stitched in before them', async () => {
    const { player, ab } = await ready({
      url: '/embed?v=badadib/xyz&t=30',
      setup: (hub) => {
        hub.adBreak.info = { sid: 's' };
        hub.adBreak.resolve.mockImplementation(async () => { hub.adBreak.resolved = true; });
        hub.adBreak.playerTimeFor.mockImplementation((s) => (hub.adBreak.resolved ? s + 15 : s));
      },
    });
    expect(ab.resolve).toHaveBeenCalled();
    expect(player.s.currentTime).toBe(45);
  });

  it('again on a fallback source while nothing played, never after', async () => {
    const { player } = await ready({ url: '/embed?v=badadib/xyz&t=30' });
    player.s.currentTime = 0;
    player.trigger('loadedmetadata');
    expect(player.s.currentTime).toBe(30);
    player.trigger('playing');
    player.s.currentTime = 0; // the viewer went back
    player.trigger('loadedmetadata');
    expect(player.s.currentTime).toBe(0);
  });
});
