// The creator's turn of the picture on the player API (rotation.js).
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { resetDb, closeTestDb } from '../../helpers/mongo.js';
import { loadServer, stopServer } from './_helpers/loadServer.js';
import { installFetch, json } from './_helpers/fakeFetch.js';
import { seedLegacy, seedEmbed } from './_helpers/fixtures.js';

let app;

beforeAll(async () => { app = await loadServer(); });
afterAll(async () => { await stopServer(); await closeTestDb(); });
beforeEach(async () => {
  await resetDb();
  installFetch(async (url) => (url === 'https://hive.test' ? json({ result: { author: '', permlink: '' } }) : undefined));
});

const rotation = async (path) => (await request(app).get(path).expect(200)).body.rotation;
const everywhere = async (permlink) => Promise.all([
  `/api/embed?v=badadib/${permlink}`, `/api/embed?v=badadib/${permlink}&info=true`,
  `/api/watch?v=badadib/${permlink}`, `/api/watch?v=badadib/${permlink}&info=true`,
].map(rotation));

describe('rotation on /api/embed and /api/watch', () => {
  it('is the turn set for the file it plays, on every answer', async () => {
    await seedEmbed({ permlink: 'side', manifest_cid: 'QmSide', rotation: 270, rotation_media: 'QmSide' });
    expect(await everywhere('side')).toEqual([270, 270, 270, 270]);
  });

  it('a replaced file starts upright, and so does a video nobody turned', async () => {
    await seedEmbed({ permlink: 'swapped', manifest_cid: 'QmNew', rotation: 90, rotation_media: 'QmOld' });
    await seedEmbed({ permlink: 'plain' });
    expect(await everywhere('swapped')).toEqual([0, 0, 0, 0]);
    expect(await everywhere('plain')).toEqual([0, 0, 0, 0]);
  });

  it('a value that is no quarter turn counts for nothing', async () => {
    await seedEmbed({ permlink: 'odd', manifest_cid: 'QmOdd', rotation: 45, rotation_media: 'QmOdd' });
    expect(await rotation('/api/embed?v=badadib/odd')).toBe(0);
  });

  it('a notice clip is never turned', async () => {
    await seedEmbed({ permlink: 'gone', status: 'deleted', manifest_cid: 'QmGone', rotation: 90, rotation_media: 'QmGone' });
    expect(await everywhere('gone')).toEqual([0, 0, 0, 0]);
  });

  it('a legacy video turns by its own file', async () => {
    await seedLegacy({ permlink: 'old', video_v2: 'ipfs://QmOldFile/manifest.m3u8', rotation: 180, rotation_media: 'ipfs://QmOldFile/manifest.m3u8' });
    expect(await rotation('/api/watch?v=badadib/old')).toBe(180);
    expect(await rotation('/api/watch?v=badadib/old&info=true')).toBe(180);
  });
});
