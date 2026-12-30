/* Are the cams really live? For watch.mjs, once a day. Every stream in
   spots.js (extra views too) is looked at twice, half a minute apart:
     HLS      down if it doesn't answer, is marked finished (ENDLIST: an old
              recording), its clock is over 10 min old, or it hasn't moved on
     YouTube  down if the video is gone or no longer live
   What can't be judged from here (a 401/403, YouTube asking for a sign-in)
   is 'unsure': noted, never a failure. */
const UA = { 'User-Agent': 'Mozilla/5.0 (allfield-watch)', 'Accept-Language': 'en' };
const OLD_MS = 10 * 60e3;

async function text(url, fetcher) {
  const r = await fetcher(url, { headers: { ...UA, Referer: 'https://allfield.online/' }, signal: AbortSignal.timeout(15e3) });
  if (r.status === 401 || r.status === 403 || r.status === 429) return { state: 'unsure', why: `answers ${r.status}` };
  if (!r.ok) return { state: 'down', why: `answers ${r.status}` };
  return { body: await r.text(), url: r.url || url };
}

// One look at a stream: { state: 'down' | 'unsure' | 'live', why, mark }.
async function look(cam, fetcher, now) {
  try {
    const yt = cam.embed.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]+)/);
    if (yt) {
      // The player page itself: the watch page wants a sign-in from GitHub's servers.
      const p = await text(`https://www.youtube-nocookie.com/embed/${yt[1]}`, fetcher);
      if (p.state) return p;
      const b = p.body.replace(/\\"/g, '"'), st = (b.match(/layabilityStatus":\{"status":"(\w+)"/) || [])[1];
      if (st === 'ERROR' || st === 'UNPLAYABLE' || st === 'LIVE_STREAM_OFFLINE') return { state: 'down', why: `YouTube says ${st}` };
      if (st === 'OK') return b.includes('liveStreamabilityRenderer') ? { state: 'live' } : { state: 'down', why: 'on YouTube, but no longer live' };
      return { state: 'unsure', why: `YouTube says ${st || 'nothing useful'}` };
    }
    let p = await text(cam.embed, fetcher);
    if (p.state) return p;
    if (!p.body.includes('#EXTM3U')) return { state: 'down', why: 'not a stream' };
    const sub = /#EXT-X-STREAM-INF/.test(p.body) && p.body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
    if (sub) { p = await text(new URL(sub.trim(), p.url).href, fetcher); if (p.state) return p; }
    if (p.body.includes('#EXT-X-ENDLIST')) return { state: 'down', why: 'a finished recording, not live' };
    const at = [...p.body.matchAll(/#EXT-X-PROGRAM-DATE-TIME:(\S+)/g)].at(-1);
    const t = at && Date.parse(at[1].replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
    if (t && now() - t > OLD_MS) return { state: 'down', why: `stuck at ${at[1].slice(0, 16)}` };
    const segs = p.body.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
    if (!segs.length) return { state: 'down', why: 'no video in it' };
    const seq = (p.body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1];
    return { state: 'live', mark: `${seq} ${segs.at(-1).split('?')[0]}` };
  } catch (e) { return { state: 'down', why: e.name === 'TimeoutError' ? 'no answer in 15 s' : `no answer (${e.message})` }; }
}

export async function checkCams(CAMS, { fetcher = fetch, now = Date.now, wait = 30e3 } = {}) {
  const list = CAMS.flatMap((c) => [{ name: c.name, ...pick(c) }, ...(c.views || []).map((v) => ({ name: `${c.name} (${v.label})`, ...pick(v) }))])
    .filter((c) => c.embed && (c.type === 'hls' || /youtube/.test(c.embed)));
  const all = () => Promise.all(list.map((c) => look(c, fetcher, now)));
  const first = await all();
  await new Promise((r) => setTimeout(r, wait));
  const second = await all();
  return list.map((c, i) => {
    const a = first[i], b = second[i];
    // Down only if it's down on the second look too: one hiccup isn't an outage.
    if (b.state === 'live' && a.mark && a.mark === b.mark) return { ...c, state: 'down', why: `frozen: nothing new in ${Math.round(wait / 1000)} s` };
    if (b.state === 'down' && a.state !== 'down') return { ...c, state: 'unsure', why: `${b.why}, but only on the second look` };
    return { ...c, state: b.state, why: b.why };
  });
}
const pick = ({ type, embed }) => ({ type, embed });
