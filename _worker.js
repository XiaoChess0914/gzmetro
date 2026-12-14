/* 广州地铁共享校正 API + 官方公告解析：Cloudflare Pages 高级模式 _worker.js
   同域路径：/api/health、/api/reports、/api/status、/api/notices、/api/notices/import、/api/notices/refresh；其余请求交给静态资源。 */
const W = 45 * 60 * 1000;
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = 3;

const cors = (env) => ({
  'Access-Control-Allow-Origin': (env && env.ALLOW_ORIGIN) || '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
});
const json = (data, status, env) => new Response(JSON.stringify(data), {
  status: status || 200,
  headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors(env)),
});
async function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, Object.assign({}, options || {}, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}
const today = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const hash = async (s) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).slice(0, 12).map((x) => x.toString(16).padStart(2, '0')).join('');
};

async function aggregate(db, line, dir, date) {
  const since = Date.now() - W;
  const r = await db.prepare(
    'SELECT shift,created_at FROM reports WHERE line_id=? AND dir_to=? AND service_date=? AND created_at>=? AND shift<>-999 ORDER BY created_at DESC LIMIT 200'
  ).bind(line, dir, date, since).all();
  const rows = (r && r.results) || [];
  const a = rows.map((x) => Number(x.shift)).filter(Number.isFinite).sort((x, y) => x - y);
  let shift = 0;
  if (a.length) {
    const m = a.length >> 1;
    shift = a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    shift = Math.round(shift * 10) / 10;
  }
  // 删班复用 reports 表：shift=-999，base_eta 存发车分钟，station_name 存 DROP:<tripNo>。
  // 这样不用改 D1 表结构，旧数据也不受影响。
  // 删班不按 45 分钟窗口过期：同一天内一直有效，避免早上删的班次中午又冒出来。
  const dr = await db.prepare(
    'SELECT station_name,base_eta,created_at FROM reports WHERE line_id=? AND dir_to=? AND service_date=? AND shift=-999 ORDER BY created_at DESC LIMIT 200'
  ).bind(line, dir, date).all();
  const seen = new Set();
  const drops = [];
  for (const x of ((dr && dr.results) || [])) {
    const name = String(x.station_name || '');
    const tripNo = name.startsWith('DROP:') ? name.slice(5) : '';
    const dep = Number(x.base_eta);
    const key = tripNo || ('@' + dep.toFixed(3));
    if (seen.has(key)) continue;
    seen.add(key);
    drops.push({ tripNo, dep, createdAt: Number(x.created_at) || 0 });
  }
  return {
    shift,
    count: a.length,
    updatedAt: Math.max(0, ...rows.map((x) => Number(x.created_at) || 0)),
    windowMin: 45,
    drops,
  };
}

async function getReports(request, env) {
  const u = new URL(request.url);
  const line = String(u.searchParams.get('line') || '');
  const dir = String(u.searchParams.get('dir') || '');
  const date = String(u.searchParams.get('date') || '');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(line) || !dir || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return json({ ok: false, error: '缺少或不合法的 line / dir / date' }, 400, env);
  }
  const a = await aggregate(env.DB, line, dir, date);
  return json(Object.assign({ ok: true, line, dir, date }, a), 200, env);
}

async function postReports(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const line = String(body.lineId || '').trim();
  const dir = String(body.dirTo || '').trim();
  const name = String(body.stationName || '').trim();
  const date = String(body.serviceDate || '').trim();
  const idx = Number(body.stationIdx);
  const isDrop = body.drop === true || body.drop === 'true';
  const baseEta = Number(body.baseEta);
  const actual = Number(body.actualMin);
  const tripNo = String(body.tripNo || '').trim();
  const dropDep = Number(body.dep);
  const cid = String(body.clientId || '').slice(0, 64);
  const commonOk = /^[A-Za-z0-9_-]{1,32}$/.test(line) && dir && dir.length <= 40 && name && name.length <= 40 &&
    date === today() && Number.isInteger(idx) && idx >= 0 && idx <= 200;
  if (!commonOk) return json({ ok: false, error: '参数不合法，或不是上海时区今天' }, 400, env);
  if (isDrop) {
    if (!tripNo || tripNo.length > 40 || !Number.isFinite(dropDep) || dropDep < 0 || dropDep > 1800) {
      return json({ ok: false, error: '删班参数不合法：需要 tripNo 和 0–1800 的 dep' }, 400, env);
    }
  } else if (!Number.isFinite(baseEta) || baseEta < -60 || baseEta > 180 ||
      !Number.isFinite(actual) || actual < 0 || actual > 30) {
    return json({ ok: false, error: '参数不合法，或不是上海时区今天' }, 400, env);
  }
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const ipHash = await hash(ip + '|' + (env.IP_SALT || 'gzmetro-sync'));
  const c = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM reports WHERE ip_hash=? AND created_at>=?'
  ).bind(ipHash, Date.now() - RATE_WINDOW).first();
  if (Number((c && c.n) || 0) >= RATE_MAX) {
    return json({ ok: false, error: '提交太频繁，请一分钟后再试' }, 429, env);
  }
  if (isDrop) {
    const tag = ('DROP:' + tripNo).slice(0, 40);
    await env.DB.prepare(
      'INSERT INTO reports (line_id,dir_to,station_idx,station_name,service_date,base_eta,actual_min,shift,client_id,ip_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(line, dir, idx, tag, date, dropDep, 0, -999, cid, ipHash, Date.now()).run();
  } else {
    const shift = Math.round(Math.max(-60, Math.min(60, actual - baseEta)) * 10) / 10;
    await env.DB.prepare(
      'INSERT INTO reports (line_id,dir_to,station_idx,station_name,service_date,base_eta,actual_min,shift,client_id,ip_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(line, dir, idx, name, date, baseEta, actual, shift, cid, ipHash, Date.now()).run();
  }
  const a = await aggregate(env.DB, line, dir, date);
  return json(Object.assign({ ok: true, line, dir, date }, a), 200, env);
}

/* ---------- 官方线路级状态 ---------- */
const OFFICIAL_STATUS = 'https://apppax.gzmtr.cn/app/message/getPrmMessageList';
const STATUS_LABELS = { 1: '运营调整', 2: '延误', 3: '中断', 4: '出入口限制' };
const STATUS_HOPE_GRACE = 30 * 60 * 1000;

function parseStatusTime(v) {
  if (!v) return 0;
  const t = Date.parse(String(v).trim().replace(' ', 'T') + '+08:00');
  return Number.isFinite(t) ? t : 0;
}

async function fetchStatusItems(env) {
  let res;
  try {
    res = await fetch(OFFICIAL_STATUS, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: 'https://cs.gzmtr.com',
        Referer: 'https://cs.gzmtr.com/ckfw/lcywgzhis_2089/',
      },
      body: JSON.stringify({ force: 'Y', scene: 'RT' }),
      cf: { cacheTtl: 20, cacheEverything: false },
    });
  } catch (err) {
    return { ok: false, items: [], error: '官方状态接口连接失败' };
  }
  if (!res.ok) return { ok: false, items: [], error: '官方状态接口返回 ' + res.status };
  let arr;
  try { arr = await res.json(); } catch {
    return { ok: false, items: [], error: '官方状态接口返回格式异常' };
  }
  if (!Array.isArray(arr)) return { ok: false, items: [], error: '官方状态接口返回格式异常' };
  const now = Date.now();
  const items = arr.map((x) => {
    const state = Number(x && x.line_state) || 0;
    return {
      lineId: String((x && x.line_id) || '').trim(),
      state,
      stateText: STATUS_LABELS[state] || '运营调整',
      start: parseStatusTime(x && x.case_start),
      end: parseStatusTime(x && x.case_end),
      hope: parseStatusTime(x && x.hope_time),
    };
  }).filter((x) => x.lineId && x.start && x.start <= now + 5 * 60 * 1000 &&
    !(x.end && x.end < now - 5 * 60 * 1000) &&
    !(x.hope && x.hope < now - STATUS_HOPE_GRACE))
    .sort((a, b) => b.start - a.start);
  return { ok: true, items };
}

async function getStatus(env) {
  const r = await fetchStatusItems(env);
  if (!r.ok) return json({ ok: false, error: r.error }, 502, env);
  return json({ ok: true, service: 'gzmetro-status', updatedAt: Date.now(), items: r.items }, 200, env);
}

/* ---------- 官方公告 / 站级效果 ---------- */
const OFFICIAL_NEWS = 'https://www.gzmtr.com/gywm/xwzx/gsxw.htm';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const NEWS_HEADERS = {
  'User-Agent': BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  Referer: 'https://www.gzmtr.com/',
};
const OFFICIAL_DELAY = 'https://cs.gzmtr.com/index/ywgz.htm';
const AI_URL = 'https://api.deepseek.com/chat/completions';
const AI_MODEL = 'deepseek-flash';
const NOTICE_WINDOW_MS = 5 * 60 * 1000;
const FALLBACK_NOTICES = [
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796378400000,
    "end": 1796399940000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "大剧院",
    "effect": "skip",
    "start": 1796378400000,
    "end": 1796399940000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796464800000,
    "end": 1796486340000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "大剧院",
    "effect": "skip",
    "start": 1796464800000,
    "end": 1796486340000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796551200000,
    "end": 1796572740000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "大剧院",
    "effect": "skip",
    "start": 1796551200000,
    "end": 1796572740000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796637600000,
    "end": 1796659140000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796724000000,
    "end": 1796745540000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796810400000,
    "end": 1796831940000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796896800000,
    "end": 1796918340000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1796983200000,
    "end": 1797004740000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "大剧院",
    "effect": "skip",
    "start": 1796983200000,
    "end": 1797004740000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1797069600000,
    "end": 1797091140000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "大剧院",
    "effect": "skip",
    "start": 1797069600000,
    "end": 1797091140000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1797156000000,
    "end": 1797177540000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "大剧院",
    "effect": "skip",
    "start": 1797156000000,
    "end": 1797177540000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  },
  {
    "lineName": "APM",
    "station": "海心沙",
    "effect": "skip",
    "start": 1797242400000,
    "end": 1797263940000,
    "source": "https://www.gzmtr.com/info/1041/10033.htm",
    "title": "广州地铁增运力保障国际灯光节，APM线部分站点晚间将“飞站”",
    "confidence": 0.9
  }
];
let noticeCache = { at: 0, data: null };

const NOTICE_KEYWORDS = /停止对外服务|暂停服务|暂停运营|停止服务|关闭|封闭|飞站|不停站通过|越站|中断|延误|恢复|调整/;
const AFFIX_ONLY = /(?:[A-Za-z]口|出入口|出口|入口)/;

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function absUrl(href, base) {
  try { return new URL(href, base).toString(); } catch { return ''; }
}

function shanghaiNowParts() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function dateAt(y, m, d, minutes) {
  return Date.UTC(y, m - 1, d, 0, 0, 0) - 8 * 3600 * 1000 + minutes * 60000;
}

function clockAt(h, m) {
  const hh = Number(h);
  const mm = Number(m);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function dateRangesFromText(text, nowParts) {
  const out = [];
  const re = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*(?:至|到|-|—|~|～)\s*(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日/g;
  let m;
  while ((m = re.exec(text))) {
    let sy = Number(m[1]) || nowParts.y;
    const sm = Number(m[2]);
    const sd = Number(m[3]);
    let ey = Number(m[4]) || sy;
    const em = Number(m[5]) || sm;
    const ed = Number(m[6]);
    if (!m[1] && !m[4] && dateAt(sy, sm, sd, 0) < Date.now() - 30 * 86400000) sy += 1;
    if (!m[4]) ey = sy;
    out.push({ sy, sm, sd, ey, em, ed });
  }
  if (!out.length) {
    const one = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/g;
    while ((m = one.exec(text))) {
      let y = Number(m[1]) || nowParts.y;
      const mo = Number(m[2]);
      const d = Number(m[3]);
      if (!m[1] && dateAt(y, mo, d, 0) < Date.now() - 30 * 86400000) y += 1;
      out.push({ sy: y, sm: mo, sd: d, ey: y, em: mo, ed: d });
    }
  }
  return out;
}

function timeWindowFromText(text) {
  let m = text.match(/(?:每天)?\s*(\d{1,2}):(\d{2})\s*(?:至|到|-|—)\s*(?:运营结束|运营时间结束|末班车|收车)/);
  if (m) {
    const start = clockAt(m[1], m[2]);
    if (start !== null) return { start, end: 23 * 60 + 59 };
  }
  m = text.match(/(?:每天)?\s*(\d{1,2}):(\d{2})\s*(?:至|到|-|—)\s*(\d{1,2}):(\d{2})/);
  if (m) {
    const start = clockAt(m[1], m[2]);
    const end = clockAt(m[3], m[4]);
    if (start !== null && end !== null) return { start, end };
  }
  return { start: 0, end: 23 * 60 + 59 };
}

function noticeTitle(html) {
  const m = String(html || '').match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  if (m) return stripHtml(m[1]);
  const t = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return t ? stripHtml(t[1]).replace(/[-_|].*$/, '').trim() : '';
}

function noticeDate(html) {
  const m = String(html || '').match(/(?:发布时间|日期)[：:]\s*(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
}

function getStationIndex(env, request) {
  return env.ASSETS.fetch(new URL('/data.json', request.url)).then((r) => {
    if (!r.ok) throw new Error('data.json ' + r.status);
    return r.json();
  }).then((data) => {
    const lines = Array.isArray(data && data.lines) ? data.lines : [];
    const stationMap = new Map();
    const lineMap = new Map();
    const stationNames = [];
    const lineNames = [];
    for (const line of lines) {
      const name = String(line.name || '');
      if (name) {
        lineNames.push(name);
        const short = name.replace(/^广州地铁/, '').replace(/线$/, '');
        if (short && short !== name) lineMap.set(short + '线', name);
      }
      for (const st of (line.stations || [])) {
        const n = String(st.name || '').trim();
        if (!n) continue;
        if (!stationMap.has(n)) stationMap.set(n, new Set());
        stationMap.get(n).add(name);
        if (!stationNames.includes(n)) stationNames.push(n);
      }
    }
    const aliases = new Map([
      ['APM线', 'APM'], ['APM', 'APM'],
      ['广佛线', '广佛线'], ['佛山2号线', '佛山2号线'], ['佛山三号线', '佛山3号线'],
      ['海珠有轨', '海珠有轨1号线'], ['海珠有轨1号线', '海珠有轨1号线'],
      ['黄埔有轨1号线', '黄埔有轨1号线'], ['黄埔有轨2号线', '黄埔有轨2号线'],
      ['南海有轨1号线', '南海有轨1号线'],
    ]);
    for (const [k, v] of lineMap) aliases.set(k, v);
    return { lines, stationMap, lineMap, stationNames, lineNames, aliases };
  });
}

function stationHits(text, index) {
  const hits = new Set();
  const names = index.stationNames.slice().sort((a, b) => b.length - a.length);
  for (const n of names) if (text.includes(n)) hits.add(n);
  return Array.from(hits);
}

function lineHits(text, index) {
  const hits = new Set();
  for (const n of index.lineNames) if (text.includes(n)) hits.add(n);
  for (const [k, v] of index.aliases) if (text.includes(k)) hits.add(v);
  return Array.from(hits);
}

function effectFromText(text) {
  if (/(全线|整条线|线路).{0,8}(中断|停运|暂停运营|停止运营)/.test(text) || /(?:中断|停运|暂停运营)/.test(text)) return 'suspended';
  if (/停止对外服务|暂停服务|停止服务|关闭|封闭/.test(text)) return 'closed';
  if (/飞站|不停站通过|越站|不停站/.test(text)) return 'skip';
  return '';
}

function articleText(html) {
  const i = String(html || '').indexOf('id="vsb_content"');
  return stripHtml(i >= 0 ? String(html).slice(i) : html);
}

function splitSentences(text) {
  return String(text || '').split(/[。；;！？!?\n\r]+/).map((s) => s.trim()).filter(Boolean);
}

function parseNoticeDoc(html, url, index, nowParts) {
  const title = noticeTitle(html);
  const text = articleText(html);
  if (!text || !title) return [];
  if (AFFIX_ONLY.test(text) && !/(停止对外服务|暂停服务|飞站|不停站通过|关闭|封闭)/.test(text)) return [];
  const out = [];
  for (const sentence of splitSentences(text)) {
    const effect = effectFromText(sentence);
    if (!effect) continue;
    const stations = stationHits(sentence, index);
    const lines = lineHits(sentence, index);
    if (!stations.length && effect !== 'suspended') continue;
    if (!lines.length && stations.length) {
      for (const st of stations) for (const ln of (index.stationMap.get(st) || [])) lines.push(ln);
    }
    const dates = dateRangesFromText(sentence, nowParts);
    if (!dates.length) continue;
    const tw = timeWindowFromText(sentence);
    const conf = effect === 'suspended' ? 0.75 : (stations.length && dates.length ? 0.9 : 0.6);
    for (const rg of dates) {
      const startDay = dateAt(rg.sy, rg.sm, rg.sd, 0);
      const endDay = dateAt(rg.ey, rg.em, rg.ed, 0);
      const days = Math.max(1, Math.min(30, Math.round((endDay - startDay) / 86400000) + 1));
      for (let k = 0; k < days; k++) {
        const day = new Date(startDay + k * 86400000 + 8 * 3600 * 1000);
        const y = day.getUTCFullYear();
        const mo = day.getUTCMonth() + 1;
        const dd = day.getUTCDate();
        const start = dateAt(y, mo, dd, tw.start);
        const end = dateAt(y, mo, dd, tw.end);
        if (effect === 'suspended') {
          for (const ln of lines) out.push({ lineName: ln, station: '', effect, start, end, source: url, title, confidence: conf });
        } else {
          for (const st of stations) {
            const lns = Array.from(index.stationMap.get(st) || []);
            const use = lns.length ? lns : lines;
            for (const ln of use) out.push({ lineName: ln, station: st, effect, start, end, source: url, title, confidence: conf });
          }
        }
      }
    }
  }
  return out;
}

async function fetchNoticeList(timeoutMs = 4000) {
  const res = await fetchWithTimeout(OFFICIAL_NEWS, {
    headers: NEWS_HEADERS,
    cf: { cacheTtl: 120, cacheEverything: true },
  }, timeoutMs);
  if (!res.ok) throw new Error('公告列表 ' + res.status);
  const html = await res.text();
  const links = [];
  const re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = absUrl(m[1], OFFICIAL_NEWS);
    const title = stripHtml(m[2]);
    if (!href || !href.includes('/info/') || !title || title.length < 6) continue;
    if (!NOTICE_KEYWORDS.test(title)) continue;
    if (links.some((x) => x.href === href)) continue;
    links.push({ href, title });
    if (links.length >= 8) break;
  }
  return links;
}

async function fetchNoticeDetail(item, timeoutMs = 2500) {
  try {
    const res = await fetchWithTimeout(item.href, {
      headers: NEWS_HEADERS,
      cf: { cacheTtl: 300, cacheEverything: true },
    }, timeoutMs);
    if (!res.ok) return null;
    return await res.text();
  } catch { return null; }
}

async function aiExtract(env, index, text) {
  if (!env.DEEPSEEK_API_KEY) return { items: [], used: false };
  const names = index.stationNames.join('、');
  const system = '你是广州地铁公告解析器。只输出 JSON 对象，不要解释。' +
    '从公告中找出受影响的线路、车站、影响类型和起止时间。' +
    'effect 只能是 closed（停止对外服务）、skip（飞站/不停站通过）、suspended（全线中断）。' +
    '每一条都必须给出一条 quote：公告正文中能直接找到的原句，句子里要同时出现站名和影响类型。' +
    '找不到原句就不要输出。输出格式：{"items":[{"lineName":"APM","station":"海心沙","effect":"skip","start":"2026-12-04 18:00","end":"2026-12-14 23:59","quote":"公告原句","confidence":0.9}]}';
  const user = '站点字典：' + names + '\n公告正文：' + text.slice(0, 6000);
  const res = await fetchWithTimeout(AI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.DEEPSEEK_API_KEY },
    body: JSON.stringify({
      model: AI_MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  }, 2500);
  if (!res.ok) return { items: [], used: true, error: 'AI ' + res.status };
  let data;
  try { data = await res.json(); } catch { return { items: [], used: true, error: 'AI 返回格式异常' }; }
  const raw = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { items: [], used: true, error: 'AI 返回不是 JSON' }; }
  const arr = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const out = [];
  for (const x of arr) {
    const st = String(x.station || '').trim();
    const ln = String(x.lineName || '').trim();
    const effect = ['closed', 'skip', 'suspended'].includes(x.effect) ? x.effect : '';
    if (!effect || !ln || (effect !== 'suspended' && !index.stationMap.has(st))) continue;
    const start = Date.parse(String(x.start || '').replace(' ', 'T') + '+08:00');
    const end = Date.parse(String(x.end || '').replace(' ', 'T') + '+08:00');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const line = index.lineNames.includes(ln) ? ln : '';
    if (!line) continue;
    const quote = String(x.quote || '').trim();
    const norm = (s) => String(s).replace(/\s+/g, '');
    if (quote.length < 4 || !norm(text).includes(norm(quote))) continue;
    if (effect !== 'suspended' && !quote.includes(st)) continue;
    const effectOk = effect === 'closed'
      ? /停止对外服务|暂停服务|关闭|封闭/.test(quote)
      : effect === 'skip' ? /飞站|不停站通过|越站|不停站/.test(quote) : /中断|停运|暂停运营/.test(quote);
    if (!effectOk) continue;
    out.push({ lineName: line, station: st, effect, start, end, source: 'ai', title: 'AI 解析', quote, confidence: Math.min(0.6, Number(x.confidence) || 0.5) });
  }
  return { items: out, used: true };
}

async function fallbackNotices(env, request) {
  try {
    const arr = FALLBACK_NOTICES;
    return (Array.isArray(arr) ? arr : [])
      .filter((x) => x && x.lineName && x.effect && x.start && x.end && x.end > Date.now() - 6 * 3600 * 1000)
      .map((x) => Object.assign({}, x, { source: 'fallback' }));
  } catch { return []; }
}

async function readNoticesFromDb(env) {
  if (!env || !env.DB) return null;
  try {
    const r = await env.DB.prepare(
      'SELECT line_name,station,effect,start_at,end_at,title,source,confidence,updated_at FROM notices WHERE end_at>? ORDER BY start_at ASC LIMIT 80'
    ).bind(Date.now() - 6 * 3600 * 1000).all();
    const rows = (r && r.results) || [];
    const items = rows.map((x) => ({
      lineName: String(x.line_name || ''),
      station: String(x.station || ''),
      effect: String(x.effect || ''),
      start: Number(x.start_at) || 0,
      end: Number(x.end_at) || 0,
      title: String(x.title || ''),
      source: 'cache',
      confidence: Number(x.confidence) || 0,
    })).filter((x) => x.lineName && x.effect && x.start && x.end);
    if (!items.length) return null;
    const updatedAt = Math.max(0, ...rows.map((x) => Number(x.updated_at) || 0));
    return { items, updatedAt, stale: Date.now() - updatedAt > 15 * 60 * 1000 };
  } catch { return null; }
}

async function writeNoticesToDb(env, items) {
  if (!env || !env.DB) return false;
  const stmts = [env.DB.prepare('DELETE FROM notices')];
  const now = Date.now();
  for (const x of (items || [])) {
    stmts.push(env.DB.prepare(
      'INSERT INTO notices (line_name,station,effect,start_at,end_at,title,source,confidence,updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
    ).bind(x.lineName, x.station || '', x.effect, x.start, x.end, x.title || '', x.source || 'official', Number(x.confidence) || 0, now));
  }
  await env.DB.batch(stmts);
  return true;
}

function cleanNoticeItems(items) {
  return (Array.isArray(items) ? items : []).map((x) => ({
    lineName: String((x && x.lineName) || '').trim(),
    station: String((x && x.station) || '').trim(),
    effect: ['closed', 'skip', 'suspended'].includes(x && x.effect) ? x.effect : '',
    start: Number(x && x.start) || 0,
    end: Number(x && x.end) || 0,
    title: String((x && x.title) || '').trim(),
    source: String((x && x.source) || '').trim(),
    confidence: Number(x && x.confidence) || 0,
  })).filter((x) => x.lineName && x.effect && x.start && x.end && x.end > Date.now() - 6 * 3600 * 1000)
    .sort((a, b) => a.start - b.start)
    .slice(0, 40);
}

async function crawlViaRelay(env) {
  const url = String(env.NOTICE_RELAY_URL || '').trim();
  const token = String(env.NOTICE_RELAY_TOKEN || '').trim();
  if (!url) return { items: [], links: 0, detailRows: 0, listError: '未配置 NOTICE_RELAY_URL', aiUsed: false, aiError: '' };
  const headers = { Accept: 'application/json' };
  if (token) {
    headers.Authorization = 'Bearer ' + token;
    headers['X-Notice-Token'] = token;
  }
  try {
    const relayTimeout = Math.max(3000, Number(env.NOTICE_RELAY_TIMEOUT_MS) || 25000);
    const res = await fetchWithTimeout(url, { headers, cf: { cacheTtl: 0 } }, relayTimeout);
    if (!res.ok) return { items: [], links: 0, detailRows: 0, listError: '国内中转 HTTP ' + res.status, aiUsed: false, aiError: '' };
    let data;
    try { data = await res.json(); } catch { return { items: [], links: 0, detailRows: 0, listError: '国内中转返回不是 JSON', aiUsed: false, aiError: '' }; }
    if (!data || data.ok === false) return { items: [], links: 0, detailRows: 0, listError: String((data && data.error) || '国内中转返回异常'), aiUsed: false, aiError: '' };
    const items = cleanNoticeItems(data.items);
    return {
      items,
      links: Number(data.links) || 0,
      detailRows: Number(data.detailRows) || (items.length ? 1 : 0),
      listError: String(data.listError || ''),
      aiUsed: !!data.aiUsed,
      aiError: String(data.aiError || ''),
    };
  } catch (e) {
    return { items: [], links: 0, detailRows: 0, listError: '国内中转不可达：' + String(e && e.message || e), aiUsed: false, aiError: '' };
  }
}

async function crawlNotices(env, request) {
  if (String(env.NOTICE_RELAY_URL || '').trim()) return crawlViaRelay(env);
  const index = await getStationIndex(env, request);
  const nowParts = shanghaiNowParts();
  const listTimeout = Math.max(1000, Number(env.NOTICE_LIST_TIMEOUT_MS) || 4000);
  const detailTimeout = Math.max(1000, Number(env.NOTICE_DETAIL_TIMEOUT_MS) || 2500);
  let links = [];
  let listError = '';
  try { links = await fetchNoticeList(listTimeout); } catch (err) { listError = String(err && err.message || err); }
  if (listError) return { items: [], links: 0, detailRows: 0, listError, aiUsed: false, aiError: '' };
  const details = await Promise.all(links.map((x) => fetchNoticeDetail(x, detailTimeout)));
  const detailRows = details.filter(Boolean).length;
  const items = [];
  for (let i = 0; i < links.length; i++) {
    const html = details[i];
    if (!html) continue;
    for (const it of parseNoticeDoc(html, links[i].href, index, nowParts)) items.push(it);
  }
  let aiUsed = false;
  let aiError = '';
  if (!items.length && env.DEEPSEEK_API_KEY) {
    const status = await fetchStatusItems(env);
    if (status.ok && status.items.length) {
      const text = links.map((x) => x.title).join('\n') + '\n' + details.filter(Boolean).map((h) => stripHtml(h)).join('\n');
      const ai = await aiExtract(env, index, text);
      aiUsed = ai.used;
      aiError = ai.error || '';
      items.push(...ai.items);
    }
  }
  const clean = cleanNoticeItems(items);
  return { items: clean, links: links.length, detailRows, listError, aiUsed, aiError };
}

async function getNotices(env, request) {
  const db = await readNoticesFromDb(env);
  if (db && db.items.length) {
    return json({ ok: true, service: 'gzmetro-notices', updatedAt: db.updatedAt, cached: true, stale: db.stale, items: db.items }, 200, env);
  }
  const fb = await fallbackNotices(env, request);
  if (fb.length) {
    return json({ ok: true, service: 'gzmetro-notices', updatedAt: Date.now(), cached: true, items: fb }, 200, env);
  }
  // 没有有效公告时返回空列表，前端显示“当前无官方运营事件”，避免把空缓存误报成更新失败
  return json({ ok: true, service: 'gzmetro-notices', updatedAt: Date.now(), cached: true, stale: true, items: [] }, 200, env);
}

async function importNotices(env, request) {
  const secret = String(env.NOTICE_IMPORT_SECRET || '');
  if (!secret) return json({ ok: false, error: '未配置 NOTICE_IMPORT_SECRET' }, 503, env);
  if (request.headers.get('Authorization') !== 'Bearer ' + secret) return json({ ok: false, error: 'unauthorized' }, 401, env);
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是 JSON' }, 400, env); }
  if (!body || !Array.isArray(body.items)) return json({ ok: false, error: 'items 必须是数组' }, 400, env);
  if (body.items.length > 100) return json({ ok: false, error: '一次最多导入 100 条' }, 413, env);
  const items = cleanNoticeItems(body.items);
  try {
    const written = await writeNoticesToDb(env, items);
    return json({ ok: true, service: 'gzmetro-notices', count: items.length, received: body.items.length, written, source: String(body.source || 'github-actions') }, 200, env);
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e) }, 502, env);
  }
}

async function refreshNotices(env, request) {
  const secret = String(env.NOTICE_REFRESH_SECRET || '');
  if (!secret) return json({ ok: false, error: '未配置 NOTICE_REFRESH_SECRET' }, 503, env);
  if (request.headers.get('Authorization') !== 'Bearer ' + secret) return json({ ok: false, error: 'unauthorized' }, 401, env);
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  try {
    const crawl = await crawlNotices(env, request);
    if (crawl.listError && !crawl.items.length) return json({ ok: false, error: '官方公告列表抓取失败：' + crawl.listError }, 502, env);
    if (crawl.links && !crawl.detailRows) return json({ ok: false, error: '官方公告正文抓取失败' }, 502, env);
    if (!crawl.items.length) {
      const cleared = await writeNoticesToDb(env, []);
      return json({ ok: true, count: 0, written: cleared, listError: crawl.listError, aiUsed: crawl.aiUsed, aiError: crawl.aiError }, 200, env);
    }
    const written = await writeNoticesToDb(env, crawl.items);
    return json({ ok: true, count: crawl.items.length, written, listError: crawl.listError, aiUsed: crawl.aiUsed, aiError: crawl.aiError }, 200, env);
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e) }, 502, env);
  }
}

/* ---------- API 入口 ---------- */
async function handleApi(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  const u = new URL(request.url);
  const p = u.pathname;
  if (p === '/api/health') {
    return json({ ok: true, service: 'gzmetro-sync', runtime: 'pages', date: today(), now: Date.now() }, 200, env);
  }
  if (p === '/api/reports') {
    if (request.method === 'GET') return getReports(request, env);
    if (request.method === 'POST') return postReports(request, env);
    return json({ ok: false, error: '方法不支持' }, 405, env);
  }
  if (p === '/api/status') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return getStatus(env);
  }
  if (p === '/api/notices/import') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return importNotices(env, request);
  }
  if (p === '/api/notices/refresh') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return refreshNotices(env, request);
  }
  if (p === '/api/notices') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return getNotices(env, request);
  }
  return json({ ok: false, error: '接口不存在' }, 404, env);
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === '/api' || u.pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  },
};

export const __test = {
  stripHtml,
  absUrl,
  dateRangesFromText,
  timeWindowFromText,
  effectFromText,
  parseNoticeDoc,
  getStationIndex,
  readNoticesFromDb,
  writeNoticesToDb,
  crawlNotices,
  crawlViaRelay,
  cleanNoticeItems,
  getNotices,
  importNotices,
  refreshNotices,
  aiExtract,
  handleApi,
};
