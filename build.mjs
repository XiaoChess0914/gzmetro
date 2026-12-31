
import fs from 'fs';

const D = 'repo_src/GuangZhouMetroTimetable-main/data/';
const P = D + 'polyline/';
const linesRaw = JSON.parse(fs.readFileSync(D + 'line-station.json', 'utf8')).businessObject;
const dtObj = JSON.parse(fs.readFileSync(D + 'daily-times.json', 'utf8'));
const daily = dtObj.records;
const serviceDate = dtObj.serviceDate;
const hwAll = JSON.parse(fs.readFileSync(D + 'headways.json', 'utf8'));
const graph = JSON.parse(fs.readFileSync(D + 'metro-graph.json', 'utf8'));
const officialRaw = JSON.parse(fs.readFileSync('gzmetro_app/official-times.json', 'utf8'));
const officialRecs = [];
for (const v of Object.values(officialRaw)) for (const r of (v.businessObject || [])) officialRecs.push(r);
function officialServiceRec(lineName, station, to) {
  return officialRecs.find(r => r.lineCn === lineName && norm(r.stationName) === norm(station) && norm(r.toStationName) === norm(to)) || null;
}

const POLY = {
  '一号线': '1号线.json', '二号线': '2号线.json', '三号线': '3号线.json', '三北线': '3号线北.json',
  '四号线': '4号线.json', '五号线': '5号线.json', '六号线': '6号线.json', '七号线': '7号线.json',
  '八号线': '8号线.json', '九号线': '9号线.json', '十号线': '10号线.json', '十一号线': '11号线.json',
  '十二号线': '12号线西.json', '十二号线（二沙岛-大学城南）': '12号线东.json',
  '十三号线': '13号线.json', '十四号线': '14号线.json', '十四号线(知识城)': '14号线(知识城).json',
  '十八号线': '18号线.json', '二十一号线': '21号线.json', '二十二号线': '22号线.json',
  '广佛线': '广佛线.json', 'APM': 'APM.json', '海珠有轨': '海珠有轨1号线.json',
  '黄埔有轨1号线': '黄埔有轨1号线.json', '黄埔有轨2号线': '黄埔有轨2号线.json',
  '佛山地铁2号线': '佛山2号线.json', '佛山地铁3号线': '佛山3号线.json', '南海有轨1号线': '南海有轨1号线.json'
};
const HWKEY = {
  '一号线': '1号线', '二号线': '2号线', '三号线': '3号线', '三北线': '3号线北', '四号线': '4号线',
  '五号线': '5号线', '六号线': '6号线', '七号线': '7号线', '八号线': '8号线', '九号线': '9号线',
  '十号线': '10号线', '十一号线': '11号线', '十二号线': '12号线西',
  '十二号线（二沙岛-大学城南）': '12号线东', '十三号线': '13号线', '十四号线': '14号线',
  '十四号线(知识城)': '14号线(知识城)', '十八号线': '18号线', '二十一号线': '21号线',
  '二十二号线': '22号线', '广佛线': '广佛线', 'APM': 'APM', '海珠有轨': '海珠有轨1号线',
  '黄埔有轨1号线': '黄埔有轨1号线', '黄埔有轨2号线': '黄埔有轨2号线',
  '佛山地铁2号线': '佛山2号线', '佛山地铁3号线': '佛山3号线', '南海有轨1号线': '南海有轨1号线'
};
const GKEY = {
  '一号线': '1号线', '二号线': '2号线', '三号线': '3号线', '三北线': '3号线', '四号线': '4号线',
  '五号线': '5号线', '六号线': '6号线', '七号线': '7号线', '八号线': '8号线', '九号线': '9号线',
  '十号线': '10号线', '十一号线': '11号线', '十二号线': '12号线',
  '十二号线（二沙岛-大学城南）': '12号线', '十三号线': '13号线', '十四号线': '14号线',
  '十四号线(知识城)': '14号线支线', '十八号线': '18号线', '二十一号线': '21号线',
  '二十二号线': '22号线', '广佛线': '广佛线', 'APM': 'APM', '南海有轨1号线': 'TNH1',
  '佛山地铁2号线': '佛山2号线', '佛山地铁3号线': '佛山3号线'
};

const ALIAS = { '虫雷岗': '礌岗', '清㘵': '清布' };
const norm = s => {
  let x = String(s).replace(/[（(][^）)]*[）)]/g, '').replace(/站$/, '').replace(/\s+/g, '');
  return ALIAS[x] || x;
};
const parseT = s => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s));
  if (!m) return null;
  let v = Number(m[1]) * 60 + Number(m[2]);
  if (Number(m[1]) < 4) v += 1440;
  return v;
};
const rad = d => d * Math.PI / 180;
function dist(a, b) {
  const R = 6371000;
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
function chaikin(coords, iterations = 2) {
  let p = coords.map(c => [c[0], c[1]]);
  for (let k = 0; k < iterations; k++) {
    if (p.length < 3) break;
    const out = [p[0]];
    for (let i = 0; i < p.length - 1; i++) {
      const a = p[i], b = p[i + 1];
      out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
      out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    out.push(p[p.length - 1]);
    p = out;
  }
  return p;
}
function prepRoute(coords) {
  const pts = coords.map(c => [c[0], c[1]]);
  const segs = []; let total = 0;
  for (let i = 0; i < pts.length - 1; i++) { const d = dist(pts[i], pts[i + 1]); segs.push(d); total += d; }
  return { pts, segs, total };
}
function project(pt, route) {
  let best = { s: 0, d: Infinity }, acc = 0;
  const kx = Math.cos(rad(pt[1]));
  for (let i = 0; i < route.pts.length - 1; i++) {
    const a = route.pts[i], b = route.pts[i + 1];
    const ax = (a[0] - pt[0]) * kx, ay = a[1] - pt[1];
    const bx = (b[0] - pt[0]) * kx, by = b[1] - pt[1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + t * dx, ay + t * dy) * 111320;
    if (d < best.d) best = { s: (acc + t * route.segs[i]) / route.total, d };
    acc += route.segs[i];
  }
  return best;
}
let gzRaw = {};
try {
  const src = fs.readFileSync(D + 'GZCoords.js', 'utf8');
  const m = src.match(/GZ_COORDS_RAW\s*=\s*(\{[\s\S]*?\});/);
  if (m) gzRaw = JSON.parse(m[1]);
} catch (e) {}
const gzCoords = {};
for (const [k, v] of Object.entries(gzRaw)) { const [, name] = k.split('|'); gzCoords[norm(name)] = v; }

const graphDirs = new Map();
const segTime = new Map();
const anySeg = new Map();
for (const e of graph.edges) {
  const m = /^([^|]+)\|([^|]+)\|([^|]+)\|发动$/.exec(e.f);
  if (!m) continue;
  const t = /^([^|]+)\|([^|]+)\|([^|]+)\|到站$/.exec(e.t);
  if (!t) continue;
  const line = m[1], dir = m[3];
  if (!graphDirs.has(line)) graphDirs.set(line, new Set());
  graphDirs.get(line).add(dir);
  segTime.set(line + '|' + dir + '|' + norm(m[2]) + '->' + norm(t[2]), e.w / 60);
  const ak = line + '|' + norm(m[2]) + '->' + norm(t[2]);
  if (!anySeg.has(ak) || anySeg.get(ak) > e.w / 60) anySeg.set(ak, e.w / 60);
}
function findGraphDir(lineName, to) {
  const gl = GKEY[lineName];
  if (!gl) return null;
  const dirs = graphDirs.get(gl);
  if (!dirs) return null;
  const target = norm(to);
  for (const d of dirs) if (norm(d.replace(/方向$/, '')) === target) return d;
  return null;
}
function headwaySegs(lineName, to, dayType) {
  const key = HWKEY[lineName];
  const obj = key && hwAll[dayType] && hwAll[dayType][key];
  if (!obj) return null;
  let d = obj[to + '方向'];
  if (!d) {
    const nk = norm(to);
    const found = Object.keys(obj).find(k => norm(k.replace(/方向$/, '')) === nk);
    if (found) d = obj[found];
  }
  if (!d) return null;
  const segs = [];
  for (const [k, v] of Object.entries(d)) {
    if (k === 'start') continue;
    const tt = parseT(k);
    if (tt != null) segs.push([tt, Number(v)]);
  }
  segs.sort((a, b) => a[0] - b[0]);
  return [[0, Number(d.start) || 4], ...segs];
}

const out = { generatedAt: new Date().toISOString(), serviceDate, lines: [] };
let lineId = 0;
for (const L of linesRaw) {
  const file = POLY[L.lineName];
  if (!file && !L.__route) continue;
  const geo = L.__geo || JSON.parse(fs.readFileSync(P + file, 'utf8'));
  const lineStr = geo.features.filter(f => f.geometry.type === 'LineString').sort((a, b) => b.geometry.coordinates.length - a.geometry.coordinates.length)[0];
  const route = L.__route ? prepRoute(L.__route) : prepRoute(lineStr.geometry.coordinates);
  if (!L.__route && !lineStr) continue;
  const pointMap = new Map();
  for (const f of geo.features) if (f.geometry.type === 'Point') pointMap.set(norm(f.properties.name), f.geometry.coordinates);
  for (const [k, v] of Object.entries(L.__coordMap || {})) pointMap.set(norm(k), v);
  const names = L.stations.map(s => s.stationName);
  const coords = []; const miss = [];
  for (const st of names) {
    let c = pointMap.get(norm(st));
    if (!c) for (const [k, v] of pointMap) if (k.startsWith(norm(st)) || norm(st).startsWith(k)) { c = v; break; }
    if (!c) c = gzCoords[norm(st)];
    if (!c) miss.push(st);
    coords.push(c || null);
  }
  const stations = L.stations.map((st, i) => {
    const c = coords[i];
    let s;
    if (c) { const pr = project(c, route); s = Math.max(0.001, Math.min(0.999, pr.s)); }
    else { s = (i / Math.max(1, names.length - 1)) * 0.995; }
    return { name: st.stationName, en: st.stationNameEn, s, c: c ? [c[0], c[1]] : null, hc: (st.hcLines || []).filter(x => x.lineName !== L.lineName).map(x => x.lineName) };
  });
  const dirs = [];
  const endpoints = L.lineName === '十一号线' ? [] : (names.length > 1 ? [names[0], names[names.length - 1]] : []);
  for (const T of endpoints) {
    const isFirst = norm(T) === norm(names[0]);
    const orderIdx = isFirst ? [...names.keys()].reverse() : [...names.keys()];
    const gdir = findGraphDir(L.lineName, T);
    const runs = [];
    for (let i = 0; i < orderIdx.length - 1; i++) {
      const A = names[orderIdx[i]], B = names[orderIdx[i + 1]];
      let r = gdir ? segTime.get(GKEY[L.lineName] + '|' + gdir + '|' + norm(A) + '->' + norm(B)) : null;
      if (r == null) r = anySeg.get(GKEY[L.lineName] + '|' + norm(A) + '->' + norm(B));
      if (r == null) {
        const ca = coords[orderIdx[i]], cb = coords[orderIdx[i + 1]];
        r = ca && cb ? Math.max(0.8, (dist(ca, cb) / 1000) / 0.583) : 1.8;
      }
      runs.push(r);
    }
    const offsets = [0];
    for (let i = 0; i < runs.length; i++) offsets.push(offsets[i] + runs[i] + (i < runs.length - 1 ? 0.42 : 0.2));
    const total = offsets[offsets.length - 1];
    if (!(total > 8 && total < 190)) continue;
    const origin = names[orderIdx[0]];
    let rec = officialServiceRec(L.lineName, origin, T);
    if (!rec) {
      for (const r of (daily[origin] || daily[origin + '站'] || [])) {
        if (r.lineCn === L.lineName && norm(r.toStationName) === norm(T)) { rec = r; break; }
      }
    }
    let first = rec ? parseT(rec.startTime) : null;
    let last = rec ? parseT(rec.endTime) : null;
    if (first == null) first = 360;
    if (last == null || last < first) last = 1380;
    const wk = headwaySegs(L.lineName, T, 'weekday') || [[0, 5]];
    const we = headwaySegs(L.lineName, T, 'weekend') || wk;
    dirs.push({ to: T, order: orderIdx, first, last, offsets, total, hw: { weekday: wk, weekend: we } });
  }
  if (L.lineName === '十一号线') {
    const gdirE = findGraphDir('十一号线', '外环');
    const runs = [];
    for (let i = 0; i < names.length - 1; i++) {
      let r = gdirE ? segTime.get('11号线|' + gdirE + '|' + norm(names[i]) + '->' + norm(names[i + 1])) : null;
      if (r == null) { const a = coords[i], b = coords[i + 1]; r = a && b ? (dist(a, b) / 1000) / 0.583 : 1.8; }
      runs.push(r);
    }
    const offsets = [0];
    for (let i = 0; i < runs.length; i++) offsets.push(offsets[i] + runs[i] + 0.42);
    const total = offsets[offsets.length - 1];
    for (const item of [['外环', false], ['内环', true]]) {
      const T = item[0], rev = item[1];
      const orderIdx = rev ? [...names.keys()].reverse() : [...names.keys()];
      const offs = rev ? offsets.map(o => total - o).reverse() : offsets;
      const wk = headwaySegs('十一号线', T, 'weekday') || [[0, 7.5]];
      const we = headwaySegs('十一号线', T, 'weekend') || wk;
      dirs.push({ to: T, order: orderIdx, first: 360, last: 1380, offsets: offs, total, hw: { weekday: wk, weekend: we } });
    }
  }
  const COLOR_FIX = {
    '一号线': '#F3D03E', '二号线': '#00629B', '三北线': '#ECA154', '三号线': '#ECA154', '四号线': '#00843D',
    '五号线': '#C5003E', '六号线': '#80276C', '七号线': '#97D700', '八号线': '#008C95', '九号线': '#71C5A8',
    '十三号线': '#8E8C13', '十四号线(知识城)': '#81312F', '十四号线': '#81312F', '十八号线': '#002E8A',
    '二十一号线': '#201747', '二十二号线': '#C8102E', '十一号线': '#F5BB17', '广佛线': '#B5D334',
    'APM': '#00BDE2', '十号线': '#6E90B6', '十二号线': '#69AB5C', '十二号线（二沙岛-大学城南）': '#69AB5C',
    '佛山地铁2号线': '#F01A34', '佛山地铁3号线': '#0066FE', '海珠有轨': '#747373', '黄埔有轨1号线': '#747373',
    '南海有轨1号线': '#747373', '黄埔有轨2号线': '#747373'
  };
  out.lines.push({ id: ++lineId, name: L.lineName, code: L.lineShowCode, color: COLOR_FIX[L.lineName] || ('#' + (L.lineColor || '88888888').slice(0, 6)), group: /有轨/.test(L.lineName) ? 'tram' : 'metro', route: route.pts, stations, dirs });
  if (miss.length) console.log('MISS', L.lineName, miss.join(','));
}
/* ---------- 2026-12-30 新线：12号线中段 / 13号线二期西段 ---------- */
const OPEN_AT = Date.parse('2026-12-30T12:00:00+08:00');
const OPEN_LINE_COORDS = {
  '景泰': [113.275887, 23.174344],
  '柯子岭': [113.272087, 23.16298],
  '麓湖': [113.281204, 23.143952],
  '建设六马路': [113.2798725, 23.1343525],
  '鸦岗': [113.1949627, 23.2276833],
  '庆丰': [113.2098072, 23.2083082],
  '凰岗': [113.212331, 23.1942388],
  '槎龙': [113.2195912, 23.1762042],
  '松洲': [113.2180454, 23.1575965],
  '罗冲围': [113.2193829, 23.1475447],
  '仓边路': [113.2666972, 23.1337097],
  '执信': [113.2898131, 23.1335421],
  '梅东路': [113.3007613, 23.1345044],
  '花城广场北': [113.317125, 23.1301749],
  '石牌南': [113.333253, 23.1291198],
  '暨大': [113.3432866, 23.128214],
  '员村山顶': [113.3498969, 23.1270201]
};
const OPEN_LINE_EN = {
  '景泰': 'Jingtai', '柯子岭': 'Keziling', '麓湖': 'Luhu', '建设六马路': 'Jianshe Liulu', '鸦岗': 'Yagang', '庆丰': 'Qingfeng',
  '凰岗': 'Huanggang', '槎龙': 'Chalong', '松洲': 'Songzhou', '罗冲围': 'Luochongwei',
  '仓边路': 'Cangbian Road', '执信': 'Zhixin', '梅东路': 'Meidong Road', '花城广场北': 'Huacheng Square North',
  '石牌南': 'Shipai South', '暨大': 'Jinan University', '员村山顶': 'Yuancun Shanding'
};
function findExistingCoord(name) {
  const n = norm(name);
  for (const l of out.lines) for (const s of l.stations) if (norm(s.name) === n && s.c) return s.c.slice();
  return null;
}
function coordOf(name) {
  return findExistingCoord(name) || OPEN_LINE_COORDS[name] || null;
}
function makeStation(name, en, hc) {
  return { name, en: en || OPEN_LINE_EN[name] || '', c: coordOf(name), hc: Array.from(new Set(hc || [])).filter(Boolean) };
}
function makeStationFrom(old, extras) {
  const own = new Set(['十二号线', '十二号线（二沙岛-大学城南）', '十三号线']);
  return {
    name: old.name, en: old.en || '', c: old.c ? old.c.slice() : coordOf(old.name),
    hc: Array.from(new Set([...(old.hc || []).filter(x => !own.has(x)), ...(extras || [])])).filter(Boolean)
  };
}
function makeDirs(mergedName, names, coords, lookupNames) {
  const endpoints = [names[0], names[names.length - 1]];
  const dirs = [];
  for (const T of endpoints) {
    const isFirst = norm(T) === norm(names[0]);
    const orderIdx = isFirst ? [...names.keys()].reverse() : [...names.keys()];
    const gdir = findGraphDir(mergedName, T);
    const runs = [];
    for (let i = 0; i < orderIdx.length - 1; i++) {
      const A = names[orderIdx[i]], B = names[orderIdx[i + 1]];
      let r = gdir ? segTime.get(GKEY[mergedName] + '|' + gdir + '|' + norm(A) + '->' + norm(B)) : null;
      if (r == null) r = anySeg.get(GKEY[mergedName] + '|' + norm(A) + '->' + norm(B));
      if (r == null) {
        const ca = coords[orderIdx[i]], cb = coords[orderIdx[i + 1]];
        r = ca && cb ? Math.max(0.8, (dist(ca, cb) / 1000) / 0.583) : 1.8;
      }
      runs.push(r);
    }
    const offsets = [0];
    for (let i = 0; i < runs.length; i++) offsets.push(offsets[i] + runs[i] + (i < runs.length - 1 ? 0.42 : 0.2));
    const total = offsets[offsets.length - 1];
    let first = null, last = null;
    const origin = names[orderIdx[0]];
    let orec = null;
    for (const ln of lookupNames) { orec = officialServiceRec(ln, origin, T); if (orec) break; }
    if (!orec) {
      for (const recs of Object.values(daily)) {
        for (const rec of (recs || [])) {
          if (!lookupNames.includes(rec.lineCn) || norm(rec.stationName) !== norm(origin) || norm(rec.toStationName) !== norm(T)) continue;
          orec = rec; break;
        }
        if (orec) break;
      }
    }
    if (orec) { first = parseT(orec.startTime); last = parseT(orec.endTime); }
    if (first == null) first = 360;
    if (last == null || last < first) last = 1380;
    let wk = null, we = null;
    for (const n of lookupNames) {
      if (!wk) wk = headwaySegs(n, T, 'weekday');
      if (!we) we = headwaySegs(n, T, 'weekend');
    }
    wk = wk || [[0, 5]];
    we = we || wk;
    dirs.push({ to: T, order: orderIdx, first, last, offsets, total, hw: { weekday: wk, weekend: we } });
  }
  return dirs;
}
function loadFullGeo(file) {
  const geo = JSON.parse(fs.readFileSync(P + file, 'utf8'));
  const lineStr = geo.features.filter(f => f.geometry.type === 'LineString').sort((a, b) => b.geometry.coordinates.length - a.geometry.coordinates.length)[0];
  const route = lineStr ? lineStr.geometry.coordinates.map(c => [c[0], c[1]]) : [];
  const pm = new Map();
  for (const f of geo.features) if (f.geometry.type === 'Point') pm.set(norm(f.properties.name), f.geometry.coordinates);
  return { route, pm };
}
function orientRoute(route, start, end) {
  if (!route.length || !start || !end) return route;
  return dist(route[0], end) < dist(route[0], start) ? route.slice().reverse() : route;
}
function addMergedLines() {
  const west = out.lines.find(l => l.name === '十二号线');
  const east = out.lines.find(l => l.name === '十二号线（二沙岛-大学城南）');
  const l13 = out.lines.find(l => l.name === '十三号线');
  if (!west || !east || !l13) return;
  west.retireAt = OPEN_AT; east.retireAt = OPEN_AT; l13.retireAt = OPEN_AT;

  // 12号线：西段9站 + 中段7站 + 东段9站 = 25站，贯通浔峰岗—大学城南
  const mid12 = [
    makeStation('景泰', 'Jingtai', []),
    makeStation('柯子岭', 'Keziling', []),
    makeStation('中医药大学', 'Guangzhou University of Chinese Medicine', ['十一号线']),
    makeStation('麓湖', 'Luhu', []),
    makeStation('建设六马路', 'Jianshe Liulu', ['五号线', '十三号线']),
    makeStation('烈士陵园', "Martyrs' Park", ['一号线']),
    makeStation('东湖', 'Donghu', ['六号线', '十号线'])
  ];
  const st12 = [
    ...west.stations.map(s => makeStationFrom(s, s.name === '西洲' ? ['十三号线'] : [])),
    ...mid12,
    ...east.stations.map(s => makeStationFrom(s, s.name === '二沙岛' ? [] : []))
  ];
  const westRev = west.route.slice().reverse();
  const eastRev = east.route.slice().reverse();
  // 12号线中段没有历史折线，补一些沿道路走向的中间点，避免站间出现生硬的直线
  const mid12Curve = [
    [113.2750, 23.1778], [113.2758, 23.1758],
    mid12[0].c,
    [113.2740, 23.1708], [113.2729, 23.1672],
    mid12[1].c,
    [113.2688, 23.1616],
    mid12[2].c,
    [113.2622, 23.1572], [113.2656, 23.1522], [113.2735, 23.1470], [113.2782, 23.1446],
    mid12[3].c,
    [113.2812, 23.1412], [113.2805, 23.1382],
    mid12[4].c,
    [113.2798, 23.1322], [113.2792, 23.1306],
    mid12[5].c,
    [113.2789, 23.1264], [113.2798, 23.1226], [113.2815, 23.1196],
    mid12[6].c,
    [113.2868, 23.1148], [113.2910, 23.1133], [113.2950, 23.1126], [113.2985, 23.1123]
  ];
  const full12 = loadFullGeo('12号线.json');
  for (const s of st12) { const c = full12.pm.get(norm(s.name)); if (c) s.c = c.slice(); }
  const route12 = orientRoute(full12.route, st12[0].c, st12[st12.length - 1].c);
  const names12 = st12.map(s => s.name);
  const coords12 = st12.map(s => s.c);
  const line12 = {
    id: ++lineId, name: '十二号线', code: '12', color: '#69AB5C', group: 'metro',
    route: route12,
    stations: st12.map(s => {
      const pr = s.c ? project(s.c, prepRoute(route12)) : null;
      return { ...s, s: pr ? Math.max(0.001, Math.min(0.999, pr.s)) : 0.5 };
    }),
    dirs: makeDirs('十二号线', names12, coords12, ['十二号线', '十二号线（二沙岛-大学城南）']),
    openAt: OPEN_AT
  };
  // 新12号线间隔：高峰取官方贯通跑图口径（工作日 5分45秒、周末 6分37秒），平峰为估算
  for (const d of line12.dirs) {
    d.hw.weekday = [[0, 8], [420, 5.75], [570, 8], [1020, 5.75], [1140, 8]];
    d.hw.weekend = [[0, 9], [600, 6.6166667], [1260, 9]];
  }
  out.lines.push(line12);

  // 13号线：二期西段19站 + 既有天河公园—新沙15站 = 34站，贯通鸦岗—新沙
  const west13 = [
    makeStation('鸦岗', 'Yagang', []), makeStation('庆丰', 'Qingfeng', []),
    makeStation('凰岗', 'Huanggang', []), makeStation('西洲', 'Xizhou', ['十二号线']),
    makeStation('槎龙', 'Chalong', []), makeStation('松洲', 'Songzhou', []),
    makeStation('罗冲围', 'Luochongwei', []), makeStation('西场', 'Xichang', ['五号线']),
    makeStation('彩虹桥', 'Caihong Bridge', ['八号线', '十一号线']), makeStation('纪念堂', 'Memorial Hall', ['二号线']),
    makeStation('仓边路', 'Cangbian Road', []), makeStation('建设六马路', 'Jianshe Liulu', ['五号线', '十二号线']),
    makeStation('执信', 'Zhixin', []), makeStation('梅东路', 'Meidong Road', []),
    makeStation('花城广场北', 'Huacheng Square North', []), makeStation('冼村', 'Xiancun', ['十八号线']),
    makeStation('石牌南', 'Shipai South', []), makeStation('暨大', 'Jinan University', []),
    makeStation('员村山顶', 'Yuancun Shanding', [])
  ];
  const old13Stations = l13.stations.map(s => makeStationFrom(s, []));
  const st13 = [...west13, ...old13Stations];
  const full13 = loadFullGeo('13号线新.json');
  for (const s of st13) { const c = full13.pm.get(norm(s.name)); if (c) s.c = c.slice(); }
  const route13 = orientRoute(full13.route, st13[0].c, st13[st13.length - 1].c);
  const names13 = st13.map(s => s.name);
  const coords13 = st13.map(s => s.c);
  const line13 = {
    id: ++lineId, name: '十三号线', code: '13', color: '#8E8C13', group: 'metro',
    route: route13,
    stations: st13.map(s => {
      const pr = s.c ? project(s.c, prepRoute(route13)) : null;
      return { ...s, s: pr ? Math.max(0.001, Math.min(0.999, pr.s)) : 0.5 };
    }),
    dirs: makeDirs('十三号线', names13, coords13, ['十三号线']),
    openAt: OPEN_AT
  };
  // 官方公告：12号线全线约63分钟；13号线长线鸦岗—新沙约87分钟、短线松洲—新沙约73分钟。
  const scaleDir = (d, target) => { if (!d || !(d.total > 0)) return; const k = target / d.total; d.offsets = d.offsets.map(o => o * k); d.total = target; };
  for (const d of line12.dirs) scaleDir(d, 63);
  for (const d of line13.dirs) scaleDir(d, 87);
  const d132 = line13.dirs.find(d => d.to === '新沙');
  const szIdx = names13.indexOf('松洲');
  if (d132 && szIdx >= 0) {
    const baseOff = d132.offsets[szIdx];
    const order = d132.order.slice(szIdx);
    const offsets = d132.offsets.slice(szIdx).map(o => o - baseOff);
    const rec = officialServiceRec('十三号线', '松洲', '新沙');
    const shortDir = {
      to: '新沙', baseTo: '新沙', short: true, order, offsets,
      total: offsets[offsets.length - 1],
      first: rec ? parseT(rec.startTime) : 372,
      last: rec ? parseT(rec.endTime) : 1362,
      hw: d132.hw, express: false,
      stopNames: order.map(i => names13[i])
    };
    d132.expDirs = [shortDir];
  }
  out.lines.push(line13);
}
addMergedLines();
out.lines.sort((a, b) => (a.group === b.group ? String(a.code).localeCompare(String(b.code)) : a.group === 'metro' ? -1 : 1));
fs.writeFileSync('/storage/emulated/0/gzmetro_app/data.json', JSON.stringify(out));
console.log('lines', out.lines.length, 'bytes', fs.statSync('/storage/emulated/0/gzmetro_app/data.json').size);
for (const l of out.lines) console.log(l.name, 'dirs', l.dirs.length, l.dirs.map(d => d.to + ':' + Math.round(d.first) + '-' + Math.round(d.last) + ' /' + d.total.toFixed(0) + 'min').join(' | '));

