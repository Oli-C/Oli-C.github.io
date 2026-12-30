/* The cam check (cams-live.mjs) against a stand-in network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCams } from '../cams-live.mjs';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const m3u8 = (seq, extra = '') => `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${seq}\n${extra}#EXTINF:6,\nseg${seq}.ts\n`;
const run = async (embed, reply, type = 'hls') => {
  let n = 0;
  const [r] = await checkCams([{ name: 'X', type, embed }], { wait: 0, now: () => NOW, fetcher: async (u) => reply(n++, String(u)) });
  return r;
};
const ok = (s) => new Response(s);

test('HLS: moving is live; frozen, finished, stale, gone and refused are told apart', async () => {
  const u = 'https://x.test/a/playlist.m3u8';
  assert.equal((await run(u, (n) => ok(m3u8(n)))).state, 'live');
  assert.match((await run(u, () => ok(m3u8(5)))).why, /^frozen/);
  assert.match((await run(u, (n) => ok(m3u8(n) + '#EXT-X-ENDLIST\n'))).why, /finished recording/);
  assert.match((await run(u, (n) => ok(m3u8(n, '#EXT-X-PROGRAM-DATE-TIME:2026-09-03T10:00:00.000+0000\n')))).why, /^stuck at 2026-09-03/);
  assert.equal((await run(u, (n) => ok(m3u8(n, '#EXT-X-PROGRAM-DATE-TIME:2026-12-30T11:59:30.000+0000\n')))).state, 'live');
  assert.deepEqual([(await run(u, () => new Response('', { status: 404 }))).state, (await run(u, () => new Response('', { status: 403 }))).state], ['down', 'unsure']);
  assert.equal((await run(u, () => { throw new Error('refused'); })).state, 'down');
  assert.equal((await run(u, (n) => (n === 0 ? new Response('', { status: 502 }) : ok(m3u8(n))))).state, 'live', 'one hiccup is forgiven');
  assert.equal((await run(u, (n) => (n === 0 ? ok(m3u8(n)) : new Response('', { status: 502 })))).state, 'unsure');
});

test('HLS: a master playlist is followed to its stream', async () => {
  const seen = [];
  const r = await run('https://x.test/a/master.m3u8', (n, u) => { seen.push(u); return ok(u.endsWith('master.m3u8') ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/b.m3u8\n' : m3u8(n)); });
  assert.equal(r.state, 'live');
  assert.ok(seen.includes('https://x.test/a/low/b.m3u8'));
});

test('YouTube: live, ended, removed, and can\'t tell', async () => {
  const u = 'https://www.youtube-nocookie.com/embed/abc_-1?autoplay=1', yt = (s) => run(u, () => ok(s), 'video');
  // As the player page has it: JSON inside a string, quotes escaped.
  const st = (s, rest = '') => String.raw`x\":{\"previewPlayabilityStatus\":{\"status\":\"${s}\"${rest}`;
  assert.equal((await yt(st('OK', String.raw`,\"liveStreamability\":{\"liveStreamabilityRenderer\":{`))).state, 'live');
  assert.match((await yt(st('OK'))).why, /no longer live/);
  assert.equal((await yt(st('UNPLAYABLE'))).state, 'down');
  assert.equal((await yt(st('LOGIN_REQUIRED'))).state, 'unsure');
  assert.equal((await yt('<html>')).state, 'unsure');
});
