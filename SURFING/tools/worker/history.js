/* ---------- History: what was measured, and what each model said ----------
   Part of the surf worker (see main.js; tools/build-worker.mjs bundles it).

   Kept in D1 (binding DB, database "surf-history") so the models can be
   judged at every lead time, not just on their latest run, and so the
   measurements outlive the sources (IPMA's feed only holds the last day).

     obs   (src, t, ws, wd, wg, h, p, d, sst, air, lvl)    one row per source per hour
             ipma:<id>   IPMA weather stations near the spots: wind (km/h), air temp
             buoy:<id>   IH / Puertos del Estado wave buoys (EMODnet): Hm0, peak
                         period and direction, sea temp, and wind where fitted (km/h,
                         as measured ~3–4 m up)
             tide:<id>   tide gauges: sea level (m)
     fc    (pt, model, t, lead, h, p, d, issued)    each wave model's forecast at each
             buoy, for every hour 0–7 days ahead; `lead` is whole days between the run
             we saw and the hour, and the first forecast seen at a lead is kept
     runs  (t, kind, n, ms, note)                  a line per archive run
     spot_hour (spot, t, h, p, d, h2, p2, d2, wwh, th, ws, wd, wg, tide, tn, sst, air, wwp, wwd)
             every spot's blended conditions, hour by hour, for each day that's
             over (raw, so any later scoring can be run over them again)
     spot_day  (spot, date, score, level, best, best_part, face_lo, face_hi, h, p, d,
             h2, d2, ws_lo, ws_hi, wd, rel, surface, tides, rise, sunset, build)
             each finished day summed up (score.js dayDigest), scored as of
             `build` (the worker build that wrote it)

   Hourly: the IPMA stations. Every 6 hours (00, 06, 12, 18 UTC): IPMA's
   synoptic stations' missing hours of the last week from SYNOP (synop.js), the buoys
   and gauges (EMODnet lags a day or more, so each picks up from its last
   stored hour), the wave models at the buoys, and the spots' finished days
   from the latest forecast build (the last two are rewritten until they
   settle, as later runs refine their hindcast).

   Size: ~40 stations + 10 buoys/gauges a day ≈ 1,200 obs rows, and ≈ 6,000
   fc rows (6 buoys × 5 models × 24 h × ~8 leads), ~100 bytes each: about
   250 MB a year, against D1's 5 GB included (10 GB per database).

   POST /ibi?key=            a Copernicus IBI run from tools/copernicus.py: kept in KV
                             (ibi:latest) for the forecast build, and its forecasts at
                             the buoys filed in fc like the other wave models'
   GET /skill/waves?days=60  every wave model's miss at the buoys by lead day
   GET /obs?src=&since=      stored measurements (one source, ≤ 31 days)
   GET /history/spot?id=&from=&to=    a spot's days (summaries; ≤ 400)
   GET /history/spot/hours?id=&date=  a spot's hours on one day
                    (or &from=&to=, up to 100 days) */

// The buoys and gauges: stations.js (bundled in).
const HIST_UA = { 'User-Agent': 'allfield-surfcams/1.0' };

// SQL literals for our own numbers and ids (no user input reaches these).
const sqlNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : 'NULL');
const sqlStr = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
// Insert rows (arrays of literals), several hundred per statement; rows
// already there are left alone.
async function insertRows(db, table, cols, rows) {
  const stmts = [];
  for (let i = 0; i < rows.length; i += 400) {
    const vals = rows.slice(i, i + 400).map((r) => `(${r.join(',')})`).join(',');
    stmts.push(db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(',')}) VALUES ${vals}`));
  }
  if (!stmts.length) return 0;
  const res = await db.batch(stmts);
  return res.reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
}
const hourIso = (t) => t.slice(0, 13) + ':00';   // "2026-10-28T14:00"

// IPMA stations within 60 km of a spot: every hour IPMA still has (~24).
const IPMA_BASE = 'https://api.ipma.pt/open-data/observation/meteorology/stations/';
const ipmaNear = (stations) => new Set(stations.filter((s) => { const [lon, lat] = s.geometry.coordinates; return CAMS.some((c) => km(c.lat, c.lng, lat, lon) <= 60); }).map((s) => String(s.properties.idEstacao)));
async function archiveIpma(db) {
  const [stations, observations] = await Promise.all([fetch(IPMA_BASE + 'stations.json').then((r) => r.json()), fetch(IPMA_BASE + 'observations.json').then((r) => r.json())]);
  const near = ipmaNear(stations);
  const rows = [];
  for (const [h, byId] of Object.entries(observations)) {
    for (const [id, o] of Object.entries(byId || {})) {
      if (!near.has(id) || !o) continue;
      const ws = o.intensidadeVentoKM >= 0 ? o.intensidadeVentoKM : null, air = o.temperatura >= -50 ? o.temperatura : null;
      if (ws == null && air == null) continue;
      rows.push([sqlStr('ipma:' + id), sqlStr(hourIso(h)), sqlNum(ws), sqlNum(IPMA_DIR[o.idDireccVento] ?? null), sqlNum(air)]);
    }
  }
  return insertRows(db, 'obs', ['src', 't', 'ws', 'wd', 'air'], rows);
}

// The nearby IPMA stations that are also synoptic stations (12005NN = WMO
// 085NN): their hours missing from the last week (IPMA's feed went quiet,
// or the worker didn't run), filled from Ogimet's SYNOP archive (synop.js),
// filed as the station's own. Hours under 3 h old are left for IPMA. One
// request for the whole Portuguese block, only when something's missing.
// Ogimet being down is noted, not an error: IPMA is the source, this the patch.
async function fillSynop(db) {
  const stations = await fetch(IPMA_BASE + 'stations.json').then((r) => r.json());
  const ids = [...ipmaNear(stations)].filter((id) => /^12005\d\d$/.test(id));
  if (!ids.length) return 0;
  const now = Date.now(), from = hourIso(new Date(now - 7 * 864e5).toISOString()), to = hourIso(new Date(now - 3 * 36e5).toISOString());
  const have = await db.prepare(`SELECT src, t FROM obs WHERE src IN (${ids.map((id) => sqlStr('ipma:' + id)).join(',')}) AND t >= ? AND t <= ?`).bind(from, to).all();
  const got = new Set(have.results.map((r) => r.src + '|' + r.t));
  if (got.size >= ids.length * (Math.round((Date.parse(to + 'Z') - Date.parse(from + 'Z')) / 36e5) + 1)) return 0;
  const stamp = (t) => t.replace(/[-T:]/g, '');
  const r = await fetch(`https://www.ogimet.com/cgi-bin/getsynop?block=085&begin=${stamp(from)}&end=${stamp(to)}`, { headers: HIST_UA });
  if (!r.ok) return `unavailable: ogimet ${r.status}`;
  const rows = [];
  for (const line of (await r.text()).split('\n')) {
    const o = decodeSynop(line);
    if (!o || o.t < from || o.t > to) continue;
    const src = 'ipma:12005' + o.wmo.slice(3);
    if (!ids.includes(src.slice(5)) || got.has(src + '|' + o.t) || (o.ws == null && o.air == null)) continue;
    got.add(src + '|' + o.t);
    rows.push([sqlStr(src), sqlStr(o.t), sqlNum(o.ws), sqlNum(o.wd == null ? null : (Math.round(o.wd / 45) % 8) * 45), sqlNum(o.air)]);
  }
  return insertRows(db, 'obs', ['src', 't', 'ws', 'wd', 'air'], rows);
}

// One EMODnet dataset since `since`, folded to one row per hour.
// ERDDAP refuses a query that starts after the dataset's recorded time
// range ("no matching results … outside of the variable's actual_range"),
// and that range can lag the data by days. So on that refusal, ask again
// from an hour before its recorded end: anything newer comes back with it
// (rows already stored are ignored on insert).
// Each feed gets FEED_MS in all, retry included: ten slow ones in a row must
// not use up the cron's 15 minutes. What a feed misses, the next run picks up.
const FEED_MS = 40e3;
async function erddapHours(ds, vars, since, retried, signal = AbortSignal.timeout(FEED_MS)) {
  const r = await fetch(`${ERDDAP}${ds}.json?time,${vars.join(',')}&time%3E${since}Z&orderBy(%22time%22)`, { headers: HIST_UA, signal });
  if (r.status === 404) {
    const end = (await r.text()).match(/actual_range: \S+ to (\d{4}-\d\d-\d\dT\d\d:\d\d)/);
    if (!retried && end && end[1] < since) return erddapHours(ds, vars, new Date(Date.parse(end[1] + 'Z') - 36e5).toISOString().slice(0, 16), true, signal);
    return [];   // nothing newer
  }
  if (!r.ok) throw new Error(`${ds} ${r.status}`);
  const byHour = {};
  for (const row of (await r.json()).table.rows) {
    const o = byHour[hourIso(row[0])] = byHour[hourIso(row[0])] || {};
    vars.forEach((v, i) => { const x = row[i + 1]; if (typeof x === 'number' && Number.isFinite(x)) o[v] = x; });
  }
  return Object.entries(byHour);
}
async function lastObs(db, src) {
  const r = await db.prepare('SELECT max(t) AS t FROM obs WHERE src = ?').bind(src).first();
  const floor = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 16);
  return r && r.t && r.t > floor ? r.t : floor;
}
async function archiveBuoys(db, errs) {
  let n = 0;
  for (const b of BUOYS) {
    try {
      const since = await lastObs(db, 'buoy:' + b.id);
      const hours = await erddapHours(b.ds, buoyVars(b), since);
      n += await insertRows(db, 'obs', ['src', 't', 'h', 'p', 'd', 'ws', 'wd', 'sst'], hours.filter(([, o]) => o.VHM0 != null || o.WSPD != null).map(([t, o]) =>
        [sqlStr('buoy:' + b.id), sqlStr(t), sqlNum(o.VHM0), sqlNum(o.VTPK), sqlNum(o.VPED ?? o.VMDR), sqlNum(o.WSPD != null ? o.WSPD * 3.6 : null), sqlNum(o.WDIR), sqlNum(o.TEMP)]));
    } catch (e) { errs.push(`buoy ${b.id}: ${e.message}`); }
  }
  for (const g of GAUGES) {
    try {
      const since = await lastObs(db, 'tide:' + g.id);
      const hours = await erddapHours(g.ds, ['SLEV'], since);
      n += await insertRows(db, 'obs', ['src', 't', 'lvl'], hours.filter(([, o]) => o.SLEV != null).map(([t, o]) => [sqlStr('tide:' + g.id), sqlStr(t), sqlNum(o.SLEV)]));
    } catch (e) { errs.push(`gauge ${g.id}: ${e.message}`); }
  }
  return n;
}

// Every wave model at every buoy, 0–7 days ahead, filed by lead day.
async function archiveWaveForecasts(db) {
  const lat = BUOYS.map((b) => b.lat).join(','), lng = BUOYS.map((b) => b.lng).join(',');
  const j = await fetch(`https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lng}&hourly=wave_height,wave_peak_period,swell_wave_peak_period,wave_direction&models=${modelIds(MARINE_MODELS)}&forecast_days=8&timezone=GMT`).then((r) => r.json());
  if (j.error) throw new Error(j.reason);
  const now = Date.now(), issued = new Date(now).toISOString().slice(0, 16), rows = [];
  asList(j).forEach((x, bi) => {
    const h = x && x.hourly; if (!h) return;
    h.time.forEach((t, i) => {
      const ahead = (Date.parse(t + ':00Z') - now) / 3.6e6;
      if (ahead < 0) return;
      const lead = Math.floor(ahead / 24);
      for (const m of MARINE_MODELS) {
        const id = m.id || m.key, hv = (h[`wave_height_${m.key}`] || [])[i];
        if (hv == null || !(hv > 0.05)) continue;
        const pv = (h[`wave_peak_period_${m.key}`] || [])[i] ?? (h[`swell_wave_peak_period_${m.key}`] || [])[i];
        rows.push([sqlStr(BUOYS[bi].id), sqlStr(id), sqlStr(t), lead, sqlNum(hv), sqlNum(pv), sqlNum((h[`wave_direction_${m.key}`] || [])[i]), sqlStr(issued)]);
      }
    });
  });
  return insertRows(db, 'fc', ['pt', 'model', 't', 'lead', 'h', 'p', 'd', 'issued'], rows);
}

// A spot's hour and its day, as spot_hour / spot_day rows.
const HOUR_COLS = ['h', 'p', 'd', 'h2', 'p2', 'd2', 'wwh', 'th', 'ws', 'wd', 'wg', 'tide', 'tn', 'wwp', 'wwd'];   // (sst, air columns stay in the table, no longer filled)
const DAY_COLS = ['spot', 'date', 'score', 'level', 'best', 'best_part', 'face_lo', 'face_hi', 'h', 'p', 'd', 'h2', 'd2', 'ws_lo', 'ws_hi', 'wd', 'rel', 'surface', 'tides', 'rise', 'sunset', 'build'];
const hourRow = (c, k) => [sqlStr(c.id), sqlStr(k.t), ...HOUR_COLS.map((f) => sqlNum(k[f]))];
function dayRow(c, day, build) {
  const g = dayDigest(c, day);
  if (!g) return null;
  return [sqlStr(c.id), sqlStr(day.date), sqlNum(g.top), g.level, sqlNum(g.best && g.best.score), sqlStr(g.best && g.best.label), sqlNum(g.hMin), sqlNum(g.hMax),
    sqlNum(g.sw.h), sqlNum(g.p), sqlNum(g.sw.d), sqlNum(g.s2 && g.s2.h), sqlNum(g.s2 && g.s2.d), sqlNum(g.wsLo), sqlNum(g.wsHi), sqlNum(g.wd), sqlStr(g.rel),
    g.surf ? g.surf.most : 'NULL', sqlStr((day.tides || []).map((e) => `${e.kind[0]}${e.t}`).join(' ')), sqlStr(day.sun && day.sun.rise), sqlStr(day.sun && day.sun.set), sqlStr(build)];
}
// Rows in, 300 a statement: replacing what's there, or leaving it.
async function putRows(db, table, cols, rows, replace) {
  const stmts = [];
  for (let i = 0; i < rows.length; i += 300) stmts.push(db.prepare(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO ${table} (${cols.join(',')}) VALUES ${rows.slice(i, i + 300).map((r) => `(${r.join(',')})`).join(',')}`));
  if (!stmts.length) return 0;
  const res = await db.batch(stmts);
  return res.reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
}

// The spots' finished days from the latest build: the hours raw, and each
// day summed up.
async function archiveSpots(db, env) {
  const fc = JSON.parse((await env.FEEDBACK.get('fc:latest')) || 'null');
  if (!fc) return 0;
  const hours = [], days = [];
  for (const c of CAMS) {
    const s = fc.spots[c.id];
    if (!s) continue;
    const today = new Date(Date.now() + (s.offset || 0) * 1000).toISOString().slice(0, 10);
    for (const day of s.days.filter((d) => d.date < today)) {
      for (const k of day.hours) hours.push(hourRow(c, k));
      const r = dayRow(c, day, WORKER_BUILD);
      if (r) days.push(r);
    }
  }
  // Replaced, not ignored: the last couple of days settle as later runs come in.
  return (await putRows(db, 'spot_hour', ['spot', 't', ...HOUR_COLS], hours, true)) + (await putRows(db, 'spot_day', DAY_COLS, days, true));
}

// POST /history/import (admin): a spot's past days from a reanalysis
// (tools/backfill.mjs), scored here with today's logic and filed as
// `build`. Days already in the history (real forecasts) are left alone;
// hours only if asked (a year of them is a lot of rows).
async function importDays(req, env, json) {
  if (!(await isAdmin(req, env))) return json({ error: 'no' }, 403);
  if (!env.DB) return json({ error: 'no history database bound' }, 503);
  let b;
  try { b = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
  const c = b && CAMS.find((x) => x.id === b.spot);
  if (!c || !Array.isArray(b.days) || !b.days.length || b.days.length > 62) return json({ error: 'spot, and 1-62 days' }, 400);
  const build = typeof b.build === 'string' && /^[\w.:-]{1,40}$/.test(b.build) ? b.build : 'import';
  const days = [], hours = [];
  for (const day of b.days) {
    if (!day || !/^\d{4}-\d\d-\d\d$/.test(day.date) || !Array.isArray(day.hours)) continue;
    const r = dayRow(c, day, build);
    if (r) days.push(r);
    if (b.hours) for (const k of day.hours) if (k && typeof k.t === 'string') hours.push(hourRow(c, k));
  }
  const d = await putRows(env.DB, 'spot_day', DAY_COLS, days, false);
  const h = hours.length ? await putRows(env.DB, 'spot_hour', ['spot', 't', ...HOUR_COLS], hours, false) : 0;
  return json({ ok: true, spot: c.id, days: days.length, filed: d, hours: h });
}

async function archiveHistory(env, force) {
  const db = env.DB;
  if (!db) return { skipped: 'no DB binding' };
  const started = Date.now(), six = force || new Date().getUTCHours() % 6 === 0, out = {};
  try { out.ipma = await archiveIpma(db); } catch (e) { out.ipma = 'error: ' + e.message; }
  if (six) {
    // A feed failing is noted, not an error: watch.mjs judges staleness and quotes this when it's stale.
    const emod = [];
    try { out.buoys = await archiveBuoys(db, emod); } catch (e) { out.buoys = 'error: ' + e.message; }
    if (emod.length) out.emodnet = 'unavailable: ' + emod.join('; ');
    try { out.fc = await archiveWaveForecasts(db); } catch (e) { out.fc = 'error: ' + e.message; }
    try { out.spots = await archiveSpots(db, env); } catch (e) { out.spots = 'error: ' + e.message; }
    try { out.synop = await fillSynop(db); } catch (e) { out.synop = 'unavailable: ' + e.message; }
  }
  out.ms = Date.now() - started;
  try { await db.prepare('INSERT OR REPLACE INTO runs (t, kind, n, ms, note) VALUES (?, ?, ?, ?, ?)').bind(new Date().toISOString().slice(0, 16), six ? 'full' : 'ipma', [out.ipma, out.buoys, out.fc, out.spots, out.synop].reduce((a, v) => a + (typeof v === 'number' ? v : 0), 0), out.ms, JSON.stringify(out)).run(); } catch {}
  return out;
}

// A Copernicus IBI run: { built, times: [UTC hours], spots: { id: { <marine var>: [..] } }, buoys: {...} }.
async function receiveIbi(req, env, json) {
  if (!(await isAdmin(req, env))) return json({ error: 'no' }, 403);
  if ((req.headers.get('Content-Length') | 0) > 3e6) return json({ error: 'too big' }, 413);
  let b;
  try { b = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
  const T = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/;
  if (!b || !Array.isArray(b.times) || !b.times.every((t) => T.test(t)) || !b.spots || typeof b.spots !== 'object' || !T.test(b.built || '')) return json({ error: 'bad run' }, 400);
  const n = b.times.length, keep = ['cell', 'km', ...MARINE];
  const clean = (rec) => Object.fromEntries(Object.entries(rec || {}).filter(([k, v]) => keep.includes(k) && Array.isArray(v) && (k === 'cell' || v.length === n)));
  const known = new Set(CAMS.map((c) => c.id));
  const run = { v: 1, built: b.built, source: String(b.source || '').slice(0, 60), times: b.times, spots: {}, buoys: {} };
  for (const [id, rec] of Object.entries(b.spots)) if (known.has(id)) run.spots[id] = clean(rec);
  for (const [id, rec] of Object.entries(b.buoys || {})) if (BUOYS.some((x) => x.id === id)) run.buoys[id] = clean(rec);
  await env.FEEDBACK.put('ibi:latest', JSON.stringify(run));
  // Its forecasts at the buoys, by lead day, for its record (as archiveWaveForecasts).
  let filed = 0;
  if (env.DB) {
    const now = Date.now(), issued = new Date(now).toISOString().slice(0, 16), rows = [];
    for (const [id, rec] of Object.entries(run.buoys)) {
      run.times.forEach((t, i) => {
        const ahead = (Date.parse(t + ':00Z') - now) / 3.6e6, hv = (rec.wave_height || [])[i];
        if (ahead < 0 || hv == null || !(hv > 0.05)) return;
        rows.push([sqlStr(id), sqlStr(IBI_MODEL.key), sqlStr(t), Math.floor(ahead / 24), sqlNum(hv), sqlNum((rec.wave_peak_period || [])[i]), sqlNum((rec.wave_direction || [])[i]), sqlStr(issued)]);
      });
    }
    try { filed = await insertRows(env.DB, 'fc', ['pt', 'model', 't', 'lead', 'h', 'p', 'd', 'issued'], rows); } catch (e) { console.log('ibi fc', e.message); }
  }
  return json({ ok: true, built: run.built, spots: Object.keys(run.spots).length, buoys: Object.keys(run.buoys).length, hours: n, filed });
}

// Routes: POST /ibi, POST /history/import, GET /skill/waves, GET /obs, GET /history/status. Null otherwise.
async function handleHistory(req, env, url, json) {
  if (req.method === 'POST' && url.pathname === '/ibi') return receiveIbi(req, env, json);
  if (req.method === 'POST' && url.pathname === '/history/import') return importDays(req, env, json);
  if (req.method !== 'GET' || !['/skill/waves', '/obs', '/history/status', '/history/refresh', '/history/spot', '/history/spot/hours'].includes(url.pathname)) return null;
  if (!env.DB) return json({ error: 'no history database bound' }, 503);
  if (url.pathname === '/history/refresh') {
    if (!(await isAdmin(req, env))) return json({ error: 'no' }, 403);
    return json({ ok: true, ...(await archiveHistory(env, true)) });
  }
  if (url.pathname === '/history/status') {
    const [obs, fc, spots, runs] = await Promise.all([
      env.DB.prepare("SELECT substr(src, 1, instr(src, ':') - 1) AS kind, count(*) AS rows, count(DISTINCT src) AS sources, min(t) AS first, max(t) AS last FROM obs GROUP BY kind").all(),
      env.DB.prepare('SELECT count(*) AS rows, count(DISTINCT model) AS models, min(t) AS first, max(t) AS last FROM fc').first(),
      env.DB.prepare('SELECT count(*) AS days, count(DISTINCT spot) AS spots, min(date) AS first, max(date) AS last FROM spot_day').first(),
      // The newest full run always rides along: it's 6-hourly behind hourly ipma runs, so the last 5 alone
      // lose it 5 h after it ran and watch.mjs then reads it as 'never'.
      env.DB.prepare("SELECT * FROM (SELECT * FROM runs ORDER BY t DESC LIMIT 5) UNION SELECT * FROM (SELECT * FROM runs WHERE kind = 'full' ORDER BY t DESC LIMIT 1) ORDER BY t DESC").all(),
    ]);
    return json({ obs: obs.results, fc, spots, runs: runs.results }, 200, { 'Cache-Control': 'public, max-age=300' });
  }
  // A spot's history: its days summed up, or one day's hours.
  if (url.pathname === '/history/spot' || url.pathname === '/history/spot/hours') {
    const id = url.searchParams.get('id') || '', D = /^\d{4}-\d\d-\d\d$/;
    if (!CAMS.some((c) => c.id === id)) return json({ error: 'id=<spot>' }, 400);
    if (url.pathname === '/history/spot/hours') {
      const date = url.searchParams.get('date'), from = url.searchParams.get('from') || date, to = url.searchParams.get('to') || date;
      if (!D.test(from || '') || !D.test(to || '') || to < from || Date.parse(to) - Date.parse(from) > 100 * 864e5) return json({ error: 'date=YYYY-MM-DD, or from= and to= up to 100 days apart' }, 400);
      const r = await env.DB.prepare('SELECT * FROM spot_hour WHERE spot = ? AND t >= ? AND t < ? ORDER BY t').bind(id, from, to + 'T99').all();
      return json({ id, from, to, hours: r.results }, 200, { 'Cache-Control': 'public, max-age=3600' });
    }
    const to = url.searchParams.get('to') || new Date().toISOString().slice(0, 10);
    const from = url.searchParams.get('from') || new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
    if (!D.test(from) || !D.test(to)) return json({ error: 'from= and to= as YYYY-MM-DD' }, 400);
    const r = await env.DB.prepare('SELECT * FROM spot_day WHERE spot = ? AND date >= ? AND date <= ? ORDER BY date LIMIT 400').bind(id, from, to).all();
    return json({ id, from, to, days: r.results }, 200, { 'Cache-Control': 'public, max-age=3600' });
  }
  if (url.pathname === '/obs') {
    const src = url.searchParams.get('src') || '', since = url.searchParams.get('since') || new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 16);
    if (!/^(ipma|buoy|tide):[\w-]{1,30}$/.test(src) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(since) || since < new Date(Date.now() - 31 * 864e5).toISOString().slice(0, 16)) return json({ error: 'src=ipma:<id>|buoy:<id>|tide:<id>, since=YYYY-MM-DDTHH:MM within 31 days' }, 400);
    const r = await env.DB.prepare('SELECT t, ws, wd, wg, h, p, d, sst, air, lvl FROM obs WHERE src = ? AND t >= ? ORDER BY t LIMIT 1000').bind(src, since).all();
    return json({ src, rows: r.results }, 200, { 'Cache-Control': 'public, max-age=600' });
  }
  // Each wave model's miss at the buoys, by lead day, over the last `days`.
  const days = Math.min(120, Math.max(1, parseInt(url.searchParams.get('days') || '60', 10) || 60));
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 16);
  // hRelC: the miss once the model's own size bias over the window is taken
  // out, as the pages do before blending.
  const r = await env.DB.prepare(`
    WITH j AS (
      SELECT f.model AS model, f.lead AS lead, f.h AS fh, o.h AS oh, f.p AS fp, o.p AS op, f.d AS fd, o.d AS od
      FROM fc f JOIN obs o ON o.src = 'buoy:' || f.pt AND o.t = f.t
      WHERE f.t >= ? AND o.h >= 0.2),
    b AS (SELECT model, avg((fh - oh) / oh) AS bias FROM j GROUP BY model)
    SELECT j.model AS model, j.lead AS lead, count(*) AS n,
      avg(abs(fh - oh) / oh) AS hRel, avg(abs(fh / (1 + b.bias) - oh) / oh) AS hRelC, avg((fh - oh) / oh) AS hBias,
      avg(CASE WHEN fp IS NOT NULL AND op IS NOT NULL THEN abs(fp - op) END) AS p,
      avg(CASE WHEN fd IS NOT NULL AND od IS NOT NULL THEN min(abs(fd - od), 360 - abs(fd - od)) END) AS dir
    FROM j JOIN b ON b.model = j.model
    GROUP BY j.model, j.lead ORDER BY j.model, j.lead`).bind(since).all();
  return json({ since, days, rows: r.results }, 200, { 'Cache-Control': 'public, max-age=1800' });
}
