// 3Speak Pro perk on the player API: `ownerPro` says whether the video's owner is a
// Pro member (embed-users), whose videos play without the 3Speak logo (proOwner.js).
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';
import { resetDb, closeTestDb, testDb } from '../../helpers/mongo.js';
import { loadServer, stopServer, serverDb, ROOT } from './_helpers/loadServer.js';
import { installFetch, json } from './_helpers/fakeFetch.js';
import { seedLegacy, seedEmbed } from './_helpers/fixtures.js';

const require = createRequire(import.meta.url);
const { clearProCache, LOOKUP_WAIT_MS } = require(`${ROOT}/proOwner.js`);

let app;
let db;

beforeAll(async () => { app = await loadServer(); db = await testDb(); });
afterAll(async () => { await stopServer(); await closeTestDb(); });
beforeEach(async () => {
  await resetDb();
  clearProCache();
  installFetch(async (url) => (url === 'https://hive.test' ? json({ result: { author: '', permlink: '' } }) : undefined));
});

const member = (username, fields = {}) => db.collection('embed-users').insertOne({ username, premium: true, ...fields });

/** Lets every collection through except embed-users, which gets `fake`. */
function fakeUsers(fake) {
  const database = serverDb().getDb();
  const real = database.collection.bind(database);
  return vi.spyOn(database, 'collection').mockImplementation((name, ...rest) => (name === 'embed-users' ? fake : real(name, ...rest)));
}

describe('ownerPro on /api/embed and /api/watch', () => {
  it('true for a Pro owner, on every web player response', async () => {
    await member('badadib');
    await seedEmbed({ permlink: 'pro-clip', hive_permlink: 'pro-clip' });
    await seedLegacy({ permlink: 'pro-legacy' });
    expect((await request(app).get('/api/embed?v=badadib/pro-clip')).body.ownerPro).toBe(true);
    expect((await request(app).get('/api/watch?v=badadib/pro-clip')).body.ownerPro).toBe(true);
    expect((await request(app).get('/api/watch?v=badadib/pro-legacy')).body.ownerPro).toBe(true);
  });

  it('false for an owner without a row, or with premium off', async () => {
    await member('ashenadib', { premium: false });
    await seedEmbed({ permlink: 'free-clip' });
    await seedEmbed({ owner: 'ashenadib', permlink: 'off-clip' });
    expect((await request(app).get('/api/embed?v=badadib/free-clip')).body.ownerPro).toBe(false);
    expect((await request(app).get('/api/watch?v=ashenadib/off-clip')).body.ownerPro).toBe(false);
  });

  it('false once a pass has ended; true while it runs', async () => {
    await member('badadib', { premium_expires_at: new Date(Date.now() - 60e3) });
    await member('ashenadib', { premium_expires_at: new Date(Date.now() + 3600e3) });
    await seedEmbed({ permlink: 'ended' });
    await seedEmbed({ owner: 'ashenadib', permlink: 'running' });
    expect((await request(app).get('/api/embed?v=badadib/ended')).body.ownerPro).toBe(false);
    expect((await request(app).get('/api/embed?v=ashenadib/running')).body.ownerPro).toBe(true);
  });

  it('an asset stored under a broken owner goes by the Hive author it belongs to', async () => {
    await member('badadib');
    await seedEmbed({ owner: 'null', permlink: 'orphan', hive_author: 'badadib', hive_permlink: 'orphan-post' });
    const res = await request(app).get('/api/watch?v=badadib/orphan-post');
    expect(res.status).toBe(200);
    expect(res.body.ownerPro).toBe(true);
  });

  it('on a placeholder too: it is still the creator\'s embed', async () => {
    await member('badadib');
    await seedEmbed({ permlink: 'still-encoding', status: 'encoding_ipfs' });
    const res = await request(app).get('/api/embed?v=badadib/still-encoding');
    expect(res.body.isPlaceholder).toBe(true);
    expect(res.body.ownerPro).toBe(true);
  });

  it('not on the mobile info response, which never asks', async () => {
    const spy = fakeUsers({ findOne: vi.fn() });
    await seedEmbed({ permlink: 'mob' });
    for (const route of ['/api/embed', '/api/watch']) {
      const res = await request(app).get(`${route}?v=badadib/mob&info=true`);
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('ownerPro');
    }
    expect(spy.mock.calls.filter(([name]) => name === 'embed-users')).toHaveLength(0);
  });

  it('cached per owner: a second request does not ask again', async () => {
    await member('badadib');
    await seedEmbed({ permlink: 'twice' });
    const findOne = vi.fn(async () => ({ username: 'badadib', premium: true }));
    fakeUsers({ findOne });
    expect((await request(app).get('/api/embed?v=badadib/twice')).body.ownerPro).toBe(true);
    expect((await request(app).get('/api/watch?v=badadib/twice')).body.ownerPro).toBe(true);
    expect(findOne).toHaveBeenCalledTimes(1);
  });
});

describe('a failed or slow Pro lookup keeps the logo and never breaks playback', () => {
  it('a lookup error: 200 with ownerPro false', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedEmbed({ permlink: 'err-clip' });
    fakeUsers({ findOne: vi.fn(async () => { throw new Error('connection reset'); }) });
    const res = await request(app).get('/api/embed?v=badadib/err-clip');
    expect(res.status).toBe(200);
    expect(res.body.ownerPro).toBe(false);
    expect(res.body.videoUrl).toBeTruthy();
  });

  it('a lookup that hangs: answered after LOOKUP_WAIT_MS with ownerPro false', async () => {
    await seedEmbed({ permlink: 'slow-clip' });
    fakeUsers({ findOne: vi.fn(() => new Promise(() => {})) });
    const started = Date.now();
    const res = await request(app).get('/api/embed?v=badadib/slow-clip');
    expect(res.status).toBe(200);
    expect(res.body.ownerPro).toBe(false);
    expect(Date.now() - started).toBeLessThan(LOOKUP_WAIT_MS + 1500);
  });
});

describe('ownerPro on a playlist\'s audio items', () => {
  const seedPlaylist = (id, items) => db.collection('playlists').insertOne({
    _id: id, owner: 'badadib', name: 'Mixed', access: 'public',
    items: items.map(([author, permlink], position) => ({ author, permlink, position })),
  });
  const seedAudio = (doc) => db.collection('embed-audio').insertOne({ status: 'published', ...doc });

  it('each audio item carries its owner\'s Pro status; video items get theirs from /api/watch', async () => {
    await member('ashenadib');
    await seedEmbed({ permlink: 'asset1', hive_permlink: 'a-video' });
    await seedAudio({ owner: 'ashenadib', permlink: 'aud1abcd', post_permlink: 'pro-episode' });
    await seedAudio({ owner: 'badadib', permlink: 'aud2abcd', post_permlink: 'free-episode' });
    await seedPlaylist('cccccccc-0001', [['ashenadib', 'pro-episode'], ['badadib', 'a-video'], ['badadib', 'free-episode']]);
    const res = await request(app).get('/api/playlist?v=badadib/cccccccc-0001');
    expect(res.status).toBe(200);
    const [proAudio, video, freeAudio] = res.body.items;
    expect(proAudio).toMatchObject({ kind: 'audio', audio: 'aud1abcd', ownerPro: true });
    expect(video).not.toHaveProperty('ownerPro');
    expect(freeAudio).toMatchObject({ kind: 'audio', audio: 'aud2abcd', ownerPro: false });
  });

  it('a playlist of videos only is answered as before, with no lookup', async () => {
    const spy = fakeUsers({ findOne: vi.fn(), find: vi.fn() });
    await seedEmbed({ permlink: 'asset2', hive_permlink: 'only-video' });
    await seedPlaylist('cccccccc-0002', [['badadib', 'only-video']]);
    const res = await request(app).get('/api/playlist?v=badadib/cccccccc-0002');
    expect(res.status).toBe(200);
    expect(res.body.items[0]).not.toHaveProperty('ownerPro');
    expect(spy.mock.calls.filter(([name]) => name === 'embed-users')).toHaveLength(0);
  });
});
