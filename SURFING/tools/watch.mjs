/* Is everything still running? Checks that each moving part of the surf
   forecast has done its job recently, and fails (so GitHub emails) naming
   whatever has gone stale. surf-watch.yml runs it every 3 hours.

     node SURFING/tools/watch.mjs [--cams]

   What it checks, and how old is too old:
     the worker's forecast build (hourly, worker cron)          3 h
     the Copernicus IBI run it's using (surf-ibi.yml, 6-hourly)  14 h
     the models' record (surf-skill.yml, 3-hourly)               8 h
     IPMA station readings filed (hourly, worker cron)           3.5 h behind IPMA's own
                                                                 feed (IPMA going quiet is
                                                                 noted, not failed; 24 h if
                                                                 the feed can't be read)
     the full history run (6-hourly, worker cron)                8 h
     the newest buoy and tide gauge readings filed               48 h (EMODnet runs a day behind;
                                                                 EMODnet itself having nothing
                                                                 newer is noted, not failed,
                                                                 bar once a week it lasts)
     the page counter worker answering                           -
     every cam really live (cams-live.mjs)                       once a day, on the 13 UTC run (or --cams),
                                                                 so a dead cam is one email a day, not eight
   Exits 1 with a line per problem; prints a line per check either way. */
import { loadSite } from './site.mjs';
import { checkCams } from './cams-live.mjs';

const SURF = 'https://surf-feedback.odj-clarke.workers.dev';
const IPMA = 'https://api.ipma.pt/open-data/observation/meteorology/stations/';
const ERDDAP = 'https://er3webapps.emodnet-physics.eu/platforms3/erddap/tabledap/';
const TALLY = 'https://allfield-tally.odj-clarke.workers.dev';
const H = 36e5, WEEK_H = 7 * 24;

const problems = [];
const ageH = (t) => (t ? (Date.now() - Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(t) ? t : t + 'Z')) / H : Infinity);
function check(name, t, maxH, why = '') {
  const a = ageH(t);
  const line = `${name}: ${t || 'never'} (${Number.isFinite(a) ? a.toFixed(1) + ' h ago' : 'no time'}, limit ${maxH} h)${a <= maxH ? '' : why}`;
  if (!(a <= maxH)) problems.push(line);
  console.log((a <= maxH ? 'ok    ' : 'STALE ') + line);
}
async function get(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'allfield-watch/1.0' } });
      if (r.ok) return await r.json();
      if (i === 2) throw new Error(`${url} → ${r.status}`);
    } catch (e) { if (i === 2) throw e; }
    await new Promise((res) => setTimeout(res, 5000));
  }
}

// IPMA readings, judged against IPMA's own feed, for the stations the worker
// files (those within 60 km of a spot). IPMA posts an hour 1-2.5 h late and
// the worker runs at :05, so any hour IPMA has that's 3.5 h old should be
// filed by now: missing it is the worker's fault. IPMA itself going quiet isn't: a warning, and the
// worker's full run patches what it can from SYNOP (worker/synop.js).
async function checkIpma(last) {
  let newest, due;
  try {
    const { CAMS, km } = loadSite();
    const [stations, obs] = await Promise.all([get(IPMA + 'stations.json'), get(IPMA + 'observations.json')]);
    const near = stations.filter((s) => { const [lon, lat] = s.geometry.coordinates; return CAMS.some((c) => km(c.lat, c.lng, lat, lon) <= 60); }).map((s) => String(s.properties.idEstacao));
    if (!near.length) throw new Error('no IPMA stations near the spots');
    const hours = Object.keys(obs).filter((h) => near.some((id) => obs[h] && obs[h][id])).map((h) => h.slice(0, 13) + ':00').sort();
    newest = hours.at(-1) || null;
    due = hours.filter((h) => ageH(h) >= 3.5).at(-1) || null;
  } catch (e) {
    console.log(`note  IPMA's feed unreadable from here (${e.message}); falling back to a 24 h limit`);
    return check('IPMA readings', last, 24);
  }
  if (!newest) {
    const line = `IPMA readings: ${last || 'never'} filed; IPMA's feed has nothing for our stations in its last 24 h (their outage, not ours)`;
    console.log('ok    ' + line);
    return console.log(`::warning::${line}`);
  }
  const line = `IPMA readings: ${last || 'never'} filed, IPMA's newest ${newest} (${ageH(newest).toFixed(1)} h ago)`;
  if (due && (!last || last < due)) { problems.push(`${line}; IPMA has had ${due} for hours, the worker hasn't filed it`); return console.log('STALE ' + line); }
  console.log('ok    ' + line + (ageH(newest) > 3 ? ' — IPMA itself is behind' : ''));
}

// Buoy and gauge readings, 48 h; but when they're older than that, judged
// against EMODnet's own newest: if it has nothing newer than what's filed,
// the outage is theirs — a warning, not a failure (as with IPMA), bar one
// failure a week while it lasts.
async function checkEmodnet(name, list, last, why) {
  if (ageH(last) <= 48) return check(name, last, 48);
  let newest;
  try {
    const ends = await Promise.all(list.map((x) => get(`${ERDDAP}${x.ds}.json?time&orderByMax(%22time%22)`).then((j) => j.table.rows[0][0])));
    newest = ends.sort().at(-1).slice(0, 13) + ':00';   // filed readings are folded to the hour
  } catch (e) {
    console.log(`note  EMODnet unreadable from here (${e.message})`);
    return check(name, last, 48, why);
  }
  if (last && newest <= last) {
    const line = `${name}: ${last} filed; EMODnet's newest is ${newest} too (their outage, not ours)`;
    // A long outage still gets an email: one a week, from the run that
    // lands in the 3 h after each full week (this runs every 3 h).
    // ponytail: stateless, so a skipped run in that window skips that week's email.
    const weeks = Math.floor(ageH(last) / WEEK_H);
    if (weeks >= 1 && ageH(last) % WEEK_H < 3) { problems.push(`${line}: ${weeks} week${weeks > 1 ? 's' : ''} now`); return console.log('STALE ' + line); }
    console.log('ok    ' + line);
    return console.log(`::warning::${line}`);
  }
  check(`${name} (EMODnet has ${newest})`, last, 48, why);
}

try {
  const fc = await get(`${SURF}/forecast`);
  check('forecast build', fc.built, 3);
  check('IBI run in it', fc.ibi, 14);
  check('models\' record', fc.skill, 8);
} catch (e) { problems.push(`forecast: ${e.message}`); console.log('FAIL  forecast:', e.message); }

try {
  const st = await get(`${SURF}/history/status`);
  const kind = (k) => (st.obs || []).find((o) => o.kind === k);
  await checkIpma(kind('ipma') && kind('ipma').last);
  const full = (st.runs || []).find((r) => r.kind === 'full');
  const note = JSON.parse((full && full.note) || '{}');
  // The worker's own fetch failures, if any, say why the readings are stale.
  const why = note.emodnet ? ` — last full run: ${note.emodnet}` : '';
  const { BUOYS, GAUGES } = loadSite();
  await checkEmodnet('buoy readings', BUOYS, kind('buoy') && kind('buoy').last, why);
  await checkEmodnet('tide gauge readings', GAUGES, kind('tide') && kind('tide').last, why);
  check('full history run', full && full.t, 8);
  if (full) {
    for (const [k, v] of Object.entries(note)) if (typeof v === 'string' && v.startsWith('error')) problems.push(`full history run, ${k}: ${v}`);
  }
} catch (e) { problems.push(`history: ${e.message}`); console.log('FAIL  history:', e.message); }

try {
  const t = await get(`${TALLY}/health`);
  console.log(t.ok ? 'ok    page counter answering' : 'FAIL  page counter');
  if (!t.ok) problems.push('page counter: not ok');
} catch (e) { problems.push(`page counter: ${e.message}`); console.log('FAIL  page counter:', e.message); }

if (process.argv.includes('--cams') || new Date().getUTCHours() === 13) {
  try {
    const cams = await checkCams(loadSite().CAMS);
    const live = cams.filter((c) => c.state === 'live').length;
    console.log(`${live === cams.length ? 'ok    ' : 'note  '}cams: ${live} of ${cams.length} live`);
    for (const c of cams.filter((x) => x.state === 'unsure')) console.log(`note  cam ${c.name}: can't tell (${c.why})`);
    // A whole host out is one problem, not one per cam.
    const host = (c) => new URL(c.embed).hostname, down = cams.filter((c) => c.state === 'down');
    for (const h of new Set(down.map(host))) {
      const d = down.filter((c) => host(c) === h), all = cams.filter((c) => host(c) === h).length;
      const lines = d.length > 3 && d.length === all ? [`all ${all} cams on ${h} are down (${d[0].why})`] : d.map((c) => `cam down, ${c.name}: ${c.why}`);
      for (const l of lines) { problems.push(l); console.log('DOWN  ' + l); }
    }
  } catch (e) { problems.push(`cams: ${e.message}`); console.log('FAIL  cams:', e.message); }
}

if (problems.length) {
  for (const p of problems) console.log(`::error::${p}`);
  process.exit(1);
}
console.log('all current');
