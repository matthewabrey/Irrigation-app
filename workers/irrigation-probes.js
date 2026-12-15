// irrigation-probes — Cloudflare Worker for the Abreys Irrigation app (irrigation.abreys.app)
// Reads the Soil Moisture Sense / IrriMAX Live probes with the API key kept as the secret IRRIMAX_KEY.
// The key never leaves this worker. Only the irrigation app's own pages may use it.
//
//   GET /last?p=GRAPHPATH   → latest reading + full / refill / stress lines + the summed line for the last 7 days
//                             (cached 30 min per graph, so the probe site is asked at most twice an hour per field)
//   GET /png?p=GRAPHPATH&days=14&w=900&h=520
//                           → the real IrriMAX graph picture. Sentek only allow this when a person asks
//                             (a tap in the app), never on a timer — so the app only calls it on a tap.
//   GET /probes             → every soil probe on the account (name, location, sensor depths) — for "Find probes automatically"
//   GET /read?n=LOGGER&d=30 → a probe's own readings (no graph needed): soil water summed down to d cm, last 7 days
//   GET /weather?n=LOGGER&days=2
//                           → a weather station / rain gauge: hourly rain, temperature, humidity, wind, sun, ETo
//                             (whatever that station records; broken sensors are dropped)
//   GET /graphs             → every current IrriMAX graph (not Archives) with its full / refill / stress lines,
//                             so "Find probes automatically" links each probe straight to its graph.
//                             Needs the optional secrets IRRIMAX_USER and IRRIMAX_PASS (the website login):
//                             the API has no "list graphs" command, so this signs in like the website does.
//   GET /                   → "ok" check
//
// GRAPHPATH is the graph's path as in Tim Blyth's email, e.g. Onions/Pickenham/Abrey66 North Sookie OW Onions.gsk

const API = 'https://www.irrimaxlive.com/api/';
const ORIGINS = ['https://irrigation.abreys.app', 'https://matthewabrey.github.io'];

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const okOrigin = ORIGINS.includes(origin);
    const cors = { 'Access-Control-Allow-Origin': okOrigin ? origin : ORIGINS[0], 'Vary': 'Origin' };
    if (request.method === 'OPTIONS') return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    const url = new URL(request.url);
    const json = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (url.pathname === '/' || url.pathname === '') return json({ ok: true, key: !!env.IRRIMAX_KEY, login: !!(env.IRRIMAX_USER && env.IRRIMAX_PASS), service: 'irrigation-probes' });
    if (!okOrigin) return json({ ok: false, error: 'Only the irrigation app can use this' }, 403);
    if (!env.IRRIMAX_KEY) return json({ ok: false, error: 'IRRIMAX_KEY is not set on this worker' }, 500);
    const KEY = '&key=' + encodeURIComponent(env.IRRIMAX_KEY);
    const f2 = n => String(n).padStart(2, '0'), since = days => { const d = new Date(Date.now() - days * 864e5); return d.getUTCFullYear() + f2(d.getUTCMonth() + 1) + f2(d.getUTCDate()) + '000000'; };
    const thin = (rows, out) => { let keep = ''; rows.forEach((r, i) => { const h = r[0].slice(0, 13); if ((+h.slice(11, 13) % 3 === 0 && h !== keep) || i === rows.length - 1) { keep = h; out.push([r[0].replace(/\//g, '-').slice(0, 16), Math.round(r[1] * 10) / 10]); } }); return out; };

    // every logger on the account with its sensors (cached an hour)
    const loggers = async fresh => {
      const ck = new Request('https://irr-probes.internal/loggers');
      const hit = !fresh && await caches.default.match(ck);
      if (hit) return hit.json();
      const r = await fetch(API + '?cmd=getloggers' + KEY);
      if (!r.ok) throw new Error('probe site said ' + r.status);
      const x = await r.text(), list = [], att = (s, a) => { const m = new RegExp(a + '="([^"]*)"').exec(s); return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#176;|&deg;/g, '°') : ''; };
      for (const m of x.matchAll(/<Logger\b([^>]*)>([\s\S]*?)<\/Logger>/g)) {
        const sens = [...m[2].matchAll(/<Sensor\b[^>]*>/g)].map(z => z[0]).map(z => ({ c: att(z, 'name'), d: +att(z, 'depth_cm'), type: att(z, 'type'), desc: att(z, 'description'), unit: att(z, 'unit') }));
        list.push({ n: att(m[1], 'name'), lat: +att(m[1], 'latitude'), lon: +att(m[1], 'longitude'), sens });
      }
      // when each logger last reported (from the installation list)
      try {
        const ri = await fetch(API + '?cmd=getloggersinfo' + KEY);
        if (ri.ok) {
          const rows = (await ri.text()).trim().split(/\r?\n/).map(l => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map(c => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));
          const h = rows[0] || [], ni = h.indexOf('Logger'), li = h.indexOf('Last reading time');
          if (ni >= 0 && li >= 0) rows.slice(1).forEach(r => { const l = list.find(x => x.n === r[ni]); if (l && r[li]) l.last = r[li].slice(0, 16); });
        }
      } catch (e) { }
      ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(list), { headers: { 'Cache-Control': 'max-age=3600' } })));
      return list;
    };
    const isSoil = l => l.sens.some(z => /Soil Water Content/i.test(z.type));

    if (url.pathname === '/graphs') {
      if (!env.IRRIMAX_USER || !env.IRRIMAX_PASS) return json({ ok: false, error: 'IRRIMAX_USER / IRRIMAX_PASS not set — graphs can’t be listed' }, 404);
      const ck = new Request('https://irr-probes.internal/graphs');
      const hit = await caches.default.match(ck);
      if (hit && !url.searchParams.get('fresh')) return json(await hit.json());
      const SITE = 'https://' + (env.IRRIMAX_HOST || 'sms.irrimaxlive.com');
      try {
        const jar = {}, keep = r => { const sc = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : (r.headers.get('set-cookie') || '').split(/,(?=\s*[^;,=\s]+=)/); sc.forEach(c => { const kv = c.split(';')[0].trim(), i = kv.indexOf('='); if (i > 0) jar[kv.slice(0, i)] = kv.slice(i + 1); }); };
        const ck2 = () => Object.keys(jar).map(k => k + '=' + jar[k]).join('; ');
        keep(await fetch(SITE + '/', { redirect: 'manual' }));                                  // session cookie first, as a browser would
        const fd = new FormData(); fd.append('username', env.IRRIMAX_USER); fd.append('password', env.IRRIMAX_PASS);
        const si = await fetch(SITE + '/?cmd=signin&tz=0', { method: 'POST', body: fd, redirect: 'manual', headers: { Cookie: ck2() } });
        keep(si);
        const msg = (await si.text()).trim();
        if (msg) throw new Error('sign-in refused: ' + msg.replace(/<[^>]+>/g, '').slice(0, 150));      // the website answers nothing when it works
        const cookie = ck2();
        const H = { Cookie: cookie };
        const ad = await fetch(SITE + '/?cmd=getalldata&uid=&tz=0&embed=0&mobile=0', { method: 'POST', headers: H });
        const all = await ad.json();
        if (!all || !all.user) throw new Error('signed in but no account data');
        const sd = await (await fetch(SITE + '/?cmd=getsharedata&uid=' + all.user.id, { method: 'POST', headers: H })).json();
        const sdb = {}; (sd.sdbs || []).forEach(x => { sdb[x.id] = x.path; });
        const graphs = (sd.graphs || []).filter(g => !/^Archives\//i.test(g.path) && /\.(gsk|gt)$/i.test(g.path))
          .map(g => ({ path: g.path, sdb: sdb[g.sdbid] || '', full: g.fv, refill: g.rv, stress: g.sv, last: g.lv, lat: g.lat, lon: g.lng }));
        const out = { ok: true, graphs, at: Date.now() };
        ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=21600' } })));
        return json(out);
      } catch (e) { return json({ ok: false, error: String(e.message || e) }, 502); }
    }

    if (url.pathname === '/probes') {
      let list; try { list = await loggers(url.searchParams.get('fresh')); } catch (e) { return json({ ok: false, error: e.message }, 502); }
      const stations = list.filter(l => !isSoil(l) && l.sens.some(z => /rain|precip/i.test(z.type)));
      return json({ ok: true, probes: list.filter(isSoil).map(l => ({ n: l.n, lat: l.lat, lon: l.lon, depths: l.sens.filter(z => /Soil Water Content/i.test(z.type)).map(z => z.d) })),
        stations: stations.map(l => ({ n: l.n, lat: l.lat, lon: l.lon, last: l.last || null, has: [...new Set(l.sens.map(z => z.type))] })), at: Date.now() });
    }

    if (url.pathname === '/weather') {
      const n = (url.searchParams.get('n') || '').trim(), days = Math.min(90, Math.max(1, +url.searchParams.get('days') || 2));
      if (!n || n.length > 120) return json({ ok: false, error: 'station name missing' }, 400);
      const ck = new Request('https://irr-probes.internal/weather/' + encodeURIComponent(n) + '/' + days);
      const hit = await caches.default.match(ck);
      if (hit && !url.searchParams.get('fresh')) return json(await hit.json());
      let list; try { list = await loggers(); } catch (e) { return json({ ok: false, error: e.message }, 502); }
      const lg = list.find(l => l.n === n);
      if (!lg) return json({ ok: false, error: 'no station called ' + n }, 404);
      // which column is which (first sensor of each kind)
      const pick = (re, d) => { const z = lg.sens.find(z => re.test(z.type) && (!d || d.test(z.desc))) || lg.sens.find(z => re.test(z.type)); return z ? z.c : null; };
      const want = { rain: pick(/rain|precip/i), temp: pick(/^temperature$/i), hum: pick(/humidity/i), wind: pick(/wind speed/i, /avg/i), gust: pick(/wind speed/i, /max/i), sun: pick(/solar|light/i), eto: pick(/^eto$/i) };
      if (want.gust === want.wind) delete want.gust;
      const r = await fetch(API + '?cmd=getreadings' + KEY + '&name=' + encodeURIComponent(n) + '&from=' + since(days));
      if (!r.ok) return json({ ok: false, error: 'probe site said ' + r.status }, 502);
      const L = (await r.text()).trim().split(/\r?\n/), hd = L[0].split(','), ix = {};
      Object.keys(want).forEach(k => { if (want[k]) { const i = hd.indexOf(want[k]); if (i > 0) ix[k] = i; } });
      const ok = { rain: v => v >= 0 && v < 100, temp: v => v > -40 && v < 50, hum: v => v >= 0 && v <= 100, wind: v => v >= 0 && v < 60, gust: v => v >= 0 && v < 80, sun: v => v >= 0 && v < 1500, eto: v => v >= 0 && v < 20 };
      const rows = [];
      for (let i = 1; i < L.length; i++) { const c = L[i].split(','), o = { t: c[0].replace(/\//g, '-').slice(0, 16) }; Object.keys(ix).forEach(k => { const v = +c[ix[k]]; o[k] = ok[k](v) ? Math.round(v * 100) / 100 : null; }); rows.push(o); }
      // a sensor that gives nothing sensible (or never changes, e.g. a stuck light sensor) is left out
      const has = Object.keys(ix).filter(k => { const v = rows.map(o => o[k]).filter(v => v != null); return v.length && (k === 'rain' || new Set(v).size > 1); });
      rows.forEach(o => Object.keys(ix).forEach(k => { if (has.indexOf(k) < 0) delete o[k]; }));
      const out = { ok: true, n, lat: lg.lat, lon: lg.lon, has, last: rows.length ? rows[rows.length - 1].t : (lg.last || null), rows, at: Date.now() };
      ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=' + (days > 7 ? 3600 : 1200) } })));
      return json(out);
    }

    if (url.pathname === '/read') {
      const n = (url.searchParams.get('n') || '').trim(), dmax = Math.min(120, Math.max(5, +url.searchParams.get('d') || 30));
      if (!n || n.length > 120) return json({ ok: false, error: 'probe name missing' }, 400);
      const ck = new Request('https://irr-probes.internal/read/' + encodeURIComponent(n) + '/' + dmax);
      const hit = await caches.default.match(ck);
      if (hit && !url.searchParams.get('fresh')) return json(await hit.json());
      const r = await fetch(API + '?cmd=getreadings' + KEY + '&name=' + encodeURIComponent(n) + '&from=' + since(7));
      if (!r.ok) return json({ ok: false, error: 'probe site said ' + r.status + (r.status === 404 ? ' — no probe called ' + n : '') }, 502);
      const L = (await r.text()).trim().split(/\r?\n/), hd = L[0].split(',');
      const cols = hd.map((h, i) => { const m = /^A\d+\((\d+)\)$/.exec(h.trim()); return m && +m[1] <= dmax ? i : -1; }).filter(i => i >= 0);
      if (!cols.length) return json({ ok: false, error: 'no soil moisture sensors on ' + n }, 404);
      const rows = [];
      for (let i = 1; i < L.length; i++) { const c = L[i].split(','); let s = 0, ok = true; cols.forEach(j => { const v = +c[j]; if (!(v >= 0)) ok = false; s += v; }); if (ok) rows.push([c[0], s]); }
      if (!rows.length) return json({ ok: false, error: 'no readings in the last 7 days' }, 404);
      const last = rows[rows.length - 1];
      const out = { ok: true, p: 'logger:' + n, v: Math.round(last[1] * 10) / 10, unit: 'mm', t: last[0].replace(/\//g, '-'), sum: cols.map(j => hd[j]).join('+'), hist: thin(rows, []), at: Date.now() };
      ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=1800' } })));
      return json(out);
    }

    const p = (url.searchParams.get('p') || '').trim();
    if (!p || !/\.gsk$/i.test(p) || p.length > 300) return json({ ok: false, error: 'graph path missing' }, 400);
    const enc = p.split('/').map(encodeURIComponent).join('/');
    const call = cmd => API + '?cmd=' + cmd + '&key=' + encodeURIComponent(env.IRRIMAX_KEY) + '&path=' + enc;

    if (url.pathname === '/last') {
      const ck = new Request('https://irr-probes.internal/last/' + enc);
      const hit = await caches.default.match(ck);
      if (hit && !url.searchParams.get('fresh')) return json(await hit.json());
      const r = await fetch(call('getlast'));
      if (!r.ok) return json({ ok: false, error: 'probe site said ' + r.status + (r.status === 404 ? ' — graph not found, check the link' : r.status === 401 ? ' — key not allowed for this graph' : '') }, 502);
      const a = (await r.text()).trim().split(',');
      const out = { ok: true, p, v: +a[0], full: +a[1], refill: +a[2], stress: +a[3], unit: a[4] || 'mm', t: (a[5] || '').replace(/\//g, '-'), hist: [], at: Date.now() };
      // the summed line for the last 7 days (the pane whose value matches getlast), 3-hourly points
      try {
        const from = new Date(Date.now() - 7 * 864e5), f2 = n => String(n).padStart(2, '0');
        const fs = from.getUTCFullYear() + f2(from.getUTCMonth() + 1) + f2(from.getUTCDate()) + '000000';
        for (const pane of [1, 0, 2]) {
          const g = await fetch(call('getgraphvalues') + '&pane=' + pane + '&from=' + fs);
          if (!g.ok) continue;
          const L = (await g.text()).trim().split(/\r?\n/);
          if (L.length < 3 || L[0].split(',').length !== 2 || /:Total/i.test(L[0])) continue;
          const last = +L[L.length - 1].split(',')[1];
          if (Math.abs(last - out.v) > 0.5) continue;
          let keep = '';
          for (let i = 1; i < L.length; i++) {
            const [t, v] = L[i].split(','), h = t.slice(0, 13);
            if (h.slice(11, 13) % 3 === 0 && h !== keep || i === L.length - 1) { keep = h; out.hist.push([t.replace(/\//g, '-').slice(0, 16), Math.round(+v * 10) / 10]); }
          }
          break;
        }
      } catch (e) { }
      ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=1800' } })));
      return json(out);
    }

    if (url.pathname === '/png') {
      const days = Math.min(60, Math.max(1, +url.searchParams.get('days') || 14));
      const w = Math.min(1600, Math.max(300, +url.searchParams.get('w') || 900)), h = Math.min(1200, Math.max(200, +url.searchParams.get('h') || 520));
      const r = await fetch(call('getpng') + '&days=' + days + '&width=' + w + '&height=' + h);
      if (!r.ok) return json({ ok: false, error: 'probe site said ' + r.status }, 502);
      return new Response(r.body, { headers: { ...cors, 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=600' } });
    }
    return json({ ok: false, error: 'unknown route' }, 404);
  }
};
