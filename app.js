/* 广州地铁 · 运行图推演
   数据：首末班 / 发车间隔 / 区间运行时分 / 线路几何
   说明：不是实时定位，仅按计划运行图推演 */
'use strict';

const NS = 'http://www.w3.org/2000/svg';
const $ = (s) => document.querySelector(s);
const rad = (d) => d * Math.PI / 180;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ORIGIN_DWELL_MIN = 1.6;
const LINE_MAX_KMH = { '十八号线': 160, '二十二号线': 160 };
const NEW_LINE_OPEN_AT = Date.parse('2026-12-30T12:00:00+08:00');
function previewNewLines() {
  try {
    const q = new URLSearchParams(location.search || '');
    return q.get('preview') === '1' || q.get('preview') === 'new' || q.get('newlines') === '1';
  } catch (_) { return false; }
}
function gateTime() {
  return previewNewLines() ? NEW_LINE_OPEN_AT + 60000 : nowSim().getTime();
}
const CALIB_KEY = 'gzmetro.calib.v1';
const DROPS_KEY = 'gzmetro.drops.v1';
const THEME_KEY = 'gzmetro.theme.v1';
const THEME_MODES = ['system', 'light', 'dark'];
const SYNC = (typeof window !== 'undefined' && window.GZSync) || null;
const STATUS_POLL_MS = 60000;
const NOTICE_POLL_MS = 5 * 60 * 1000;
const NOTICE_RETRY_MS = 30 * 1000;
let noticeTimer = null;
const OFFICIAL_STATUS_URL = 'https://apppax.gzmtr.cn/app/message/getPrmMessageList';
const STATUS_LABELS = { 1: '运营调整', 2: '延误', 3: '中断', 4: '出入口限制' };
const STATUS_LINE_ALIASES = { '3N': '三北线', '30': '三北线', '14Z': '十四号线(知识城)', '32': '十四号线(知识城)' };
function syncEnabled() { return !!(SYNC && SYNC.enabled); }
function authOnMain() { return !!(SYNC && SYNC.enabled && SYNC.sameOrigin === true); }
function backupReadOnly() { return !!(SYNC && SYNC.enabled && SYNC.sameOrigin === false); }
function authRequired() { return authOnMain(); }
function isLoggedIn() { return !!(state.user && state.user.id); }
function writeGate(action) {
  if (!syncEnabled()) return '';
  if (backupReadOnly()) return 'GitHub Pages 备用站只读，请到主站登录后使用' + action;
  if (authRequired() && !state.authReady) return '登录服务加载中，请稍后重试';
  if (authRequired() && !isLoggedIn()) return '请先登录后再' + action;
  if (authRequired() && isLoggedIn() && state.user.approved === false) return '邮箱待管理员同意后才能' + action;
  return '';
}
function canWriteNow() { return !writeGate('校正'); }
function todayKeyShanghai(d = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(d);
    const o = {};
    for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
    if (o.year && o.month && o.day) return o.year + '-' + o.month + '-' + o.day;
  } catch {}
  return todayKey(d);
}

const state = {
  data: null,
  line: null,
  station: -1,
  speed: 1,
  baseReal: 0,
  baseSim: 0,
  timeOverride: false,
  day: 'weekday',
  calib: null,
  drops: null,
  remote: null,
  remoteSeq: 0,
  remoteError: '',
  status: [],
  statusSeq: 0,
  statusError: '',
  statusOk: false,
  notices: [],
  noticesSeq: 0,
  noticesError: '',
  noticesOk: false,
  noticesUpdatedAt: 0,
  openNotices: new Set(),
  weather: null,
  dataMin: -1,
  view: { z: 1, x: 0, y: 0 },
  trains: [],
  tip: null,
  lastPanelSec: -1,
  theme: 'system',
  authConfig: null,
  user: null,
  authReady: false,
  authError: '',
  turnstileSiteKey: '',
  turnstileWrite: null,
  turnstileLogin: null,
  turnstileProfile: null,
  turnstileLog: null,
  turnstileTokens: { write: '', login: '', profile: '', log: '' },
  profileUser: null,
  profileAvatarData: '',
  profileAvatarReset: false,
  logEvents: [],
  logHasMore: false,
  logNextBefore: null,
  logLine: '',
  logAction: '',
  logLoading: false,
  logSeq: 0,
  confirmResolver: null,
};

const depCache = new Map();
const colorByName = new Map();

/* ---------- 登录认证 / Turnstile ---------- */
function loadTurnstileScript() {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.turnstile) return Promise.resolve(true);
  if (loadTurnstileScript._p) return loadTurnstileScript._p;
  loadTurnstileScript._p = new Promise((resolve) => {
    try {
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true; s.defer = true;
      s.onload = () => resolve(true);
      s.onerror = () => { loadTurnstileScript._p = null; resolve(false); };
      (document.head || document.documentElement).appendChild(s);
    } catch (e) { resolve(false); }
  });
  return loadTurnstileScript._p;
}
function turnstileEl(kind) {
  const map = { login: 'authTurnstile', write: 'calibTurnstile', profile: 'profileTurnstile', log: 'logTurnstile' };
  return $('#' + (map[kind] || 'calibTurnstile'));
}
function turnstileStateKey(kind) {
  if (kind === 'login') return 'turnstileLogin';
  if (kind === 'profile') return 'turnstileProfile';
  if (kind === 'log') return 'turnstileLog';
  return 'turnstileWrite';
}
function mountTurnstileWidget(kind) {
  if (typeof window === 'undefined' || !window.turnstile || !state.turnstileSiteKey) return;
  const key = turnstileStateKey(kind);
  if (state[key] != null) return;
  const el = turnstileEl(kind);
  if (!el) return;
  el.hidden = false;
  try {
    const id = window.turnstile.render(el, {
      sitekey: state.turnstileSiteKey,
      theme: 'auto',
      size: kind === 'write' ? 'compact' : 'normal',
      callback: (token) => { state.turnstileTokens[kind] = token || ''; },
      'expired-callback': () => { state.turnstileTokens[kind] = ''; },
      'error-callback': () => { state.turnstileTokens[kind] = ''; },
    });
    state[key] = id;
  } catch (e) {}
}
function resetTurnstile(kind) {
  if (!state.turnstileTokens) state.turnstileTokens = {};
  state.turnstileTokens[kind] = '';
  const key = turnstileStateKey(kind);
  if (typeof window !== 'undefined' && window.turnstile && state[key] != null) {
    try { window.turnstile.reset(state[key]); } catch (e) {}
  }
}
function currentTurnstileToken(kind) {
  return state.turnstileTokens[kind] || '';
}
function turnstileRequiredForWrite() {
  return !!(authRequired() && state.authConfig && state.authConfig.turnstile);
}
function showCalibMessage(msg) {
  const note = $('#calibNote');
  if (note) note.textContent = msg;
}
function adminContactEmail() {
  const cfg = state.authConfig || {};
  return String(cfg.contactEmail || (SYNC && SYNC.adminEmail) || (typeof window !== 'undefined' && window.GZ_SYNC && window.GZ_SYNC.adminEmail) || '').trim();
}
function adminMailtoLink(user) {
  const to = adminContactEmail();
  if (!to) return '';
  const uname = user && user.name ? user.name : '';
  const email = user && user.email ? user.email : '';
  const subject = '广州地铁推演账号邮箱确认 - ' + uname;
  const body = '管理员你好：\n\n我已注册广州地铁推演账号，请同意我的邮箱。\n用户名：' + uname + '\n注册邮箱：' + email + '\n\n谢谢。';
  return 'mailto:' + to + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
}
function renderAuthModal(forceProfile) {
  const user = state.user;
  const logged = $('#authLogged');
  const box = $('#authLoginBox');
  if (logged) logged.hidden = !user;
  if (box) box.hidden = !!user;
  const nameEl = $('#authUserName');
  if (nameEl) nameEl.textContent = user ? (user.name || '已登录') : '--';
  const emailEl = $('#authUserEmail');
  if (emailEl) emailEl.textContent = user ? (user.email || '未提供邮箱') : '';
  if (user && (forceProfile || state.profileUser !== user.id)) {
    state.profileUser = user.id;
    state.profileAvatarData = '';
    state.profileAvatarReset = false;
    const pf = $('#profileName');
    if (pf) pf.value = user.name || '';
  }
  const pAvatar = $('#profileAvatar');
  if (pAvatar && user) {
    pAvatar.src = state.profileAvatarData || (state.profileAvatarReset ? 'logo-full.png' : (user.avatar || 'logo-full.png'));
  }
  const cfg = state.authConfig || {};
  const providers = cfg.providers || {};
  const g = $('#authGoogle'), gh = $('#authGithub'), x = $('#authX'), q = $('#authQq');
  if (g) g.disabled = !providers.google;
  if (gh) gh.disabled = !providers.github;
  if (x) x.disabled = !providers.x;
  if (q) q.disabled = !providers.qq;
  const emailOk = providers.email === true;
  const em = $('#authEmail'), send = $('#authSendCode'), code = $('#authCode'), verify = $('#authVerify');
  if (em) em.disabled = !emailOk;
  if (send) send.disabled = !emailOk;
  if (code) code.disabled = !emailOk;
  if (verify) verify.disabled = !emailOk;
  const emailSec = $('#authEmailSection');
  if (emailSec) emailSec.hidden = !emailOk;
  const pNote = $('#authProviderNote');
  if (pNote) {
    if (!state.authReady) pNote.textContent = '登录配置加载中…';
    else {
      const missing = [];
      if (!providers.google) missing.push('Google');
      if (!providers.github) missing.push('GitHub');
      if (!providers.qq) missing.push('QQ');
      if (!providers.x) missing.push('X');
      if (!emailOk) missing.push('邮箱');
      pNote.textContent = missing.length ? '未配置：' + missing.join(' / ') + '（可在下方用用户名/密码登录）' : '';
    }
  }
  const tv = $('#authTurnstile');
  if (tv) {
    tv.hidden = !(state.turnstileSiteKey && state.authConfig && state.authConfig.turnstile && !user);
  }
  const pTv = $('#profileTurnstile');
  const showProfileTv = !!(user && state.turnstileSiteKey && state.authConfig && state.authConfig.turnstile);
  if (pTv) {
    pTv.hidden = !showProfileTv;
    const am = $('#authModal');
    if (showProfileTv && (!am || !am.hidden)) mountTurnstileWidget('profile');
  }
  const statusEl = $('#authEmailStatus');
  const mailBtn = $('#authMailAdmin');
  const emailApproved = !user || user.approved !== false;
  if (statusEl) {
    if (!user) statusEl.textContent = '';
    else if (!emailApproved) {
      const to = adminContactEmail();
      statusEl.textContent = '邮箱还未被管理员同意。请用你自己的邮箱发确认邮件到 ' + (to || '管理员邮箱') + '，管理员在后台点“同意邮箱”后即可提交校正、删班等操作。';
    } else statusEl.textContent = '邮箱已由管理员同意，可以使用全部写入功能。';
  }
  if (mailBtn) {
    mailBtn.hidden = !user || emailApproved;
    if (user && !emailApproved) {
      const to = adminContactEmail();
      mailBtn.textContent = to ? '用我的邮箱发确认邮件给 ' + to : '未配置管理员邮箱';
      mailBtn.disabled = !to;
    }
  }
  const note = $('#authNote');
  if (note && state.authError) note.textContent = state.authError;
}
function refreshAuthUI() {
  const btn = $('#authBtn');
  if (btn) {
    btn.hidden = !authOnMain();
    if (authOnMain()) {
      const u = state.user;
      btn.textContent = u ? ((u.name || '已登录') + (u.approved === false ? '（邮箱待同意）' : '')) : '登录';
      btn.title = u ? '已登录，点击查看账号' : '登录后可使用校正和删班';
    }
  }
  renderAuthModal();
}
async function initAuth() {
  if (!authOnMain()) { refreshAuthUI(); return; }
  try {
    const cfg = await SYNC.authConfig();
    state.authConfig = cfg || {};
    state.turnstileSiteKey = state.authConfig.turnstileSiteKey || '';
    const me = await SYNC.me();
    state.user = (me && me.user) || null;
    state.authReady = true;
    state.authError = '';
    const err = new URLSearchParams(location.search || '').get('auth_error');
    if (err) state.authError = err;
  } catch (e) {
    state.authReady = true;
    state.authError = (e && e.message) || '登录服务加载失败';
  }
  refreshAuthUI();
  if (state.turnstileSiteKey) {
    loadTurnstileScript().then((ok) => {
      if (!ok) { state.authError = state.authError || '人机验证加载失败'; renderAuthModal(); renderCalib(); return; }
      mountTurnstileWidget('write');
      renderAuthModal();
      renderCalib();
    });
  }
  if (state.line) refreshRemote();
  renderCalib();
}
function openAuthModal() {
  renderAuthModal(true);
  showModal('#authModal');
  if (state.turnstileSiteKey) loadTurnstileScript().then((ok) => {
    if (!ok) return;
    if (isLoggedIn()) mountTurnstileWidget('profile');
    else mountTurnstileWidget('login');
  });
}
function authOpenProvider(provider) {
  if (!SYNC || typeof SYNC.loginUrl !== 'function') { setAuthNote('登录服务未加载'); return; }
  const url = SYNC.loginUrl(provider);
  if (url) location.href = url;
}
function setAuthNote(msg) {
  const note = $('#authNote');
  if (note) note.textContent = msg;
}
async function authSendEmailCode() {
  const emailEl = $('#authEmail');
  const email = String((emailEl && emailEl.value) || '').trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setAuthNote('请输入有效邮箱地址'); return; }
  if (!SYNC || typeof SYNC.emailStart !== 'function') { setAuthNote('邮箱登录服务未加载'); return; }
  if (state.turnstileSiteKey && !currentTurnstileToken('login')) { setAuthNote('请先完成上方人机验证'); return; }
  const btn = $('#authSendCode');
  if (btn) btn.disabled = true;
  try {
    await SYNC.emailStart(email, currentTurnstileToken('login'));
    setAuthNote('验证码已发送到 ' + email + '，10 分钟内有效。');
    resetTurnstile('login');
  } catch (e) {
    setAuthNote('发送失败：' + ((e && e.message) || e));
    resetTurnstile('login');
  } finally {
    if (btn) btn.disabled = false;
    renderAuthModal();
  }
}
async function authVerifyEmailCode() {
  const email = String(($('#authEmail') && $('#authEmail').value) || '').trim();
  const code = String(($('#authCode') && $('#authCode').value) || '').trim();
  if (!email || !/^\d{6}$/.test(code)) { setAuthNote('请输入邮箱和 6 位验证码'); return; }
  if (!SYNC || typeof SYNC.emailVerify !== 'function') { setAuthNote('邮箱登录服务未加载'); return; }
  const btn = $('#authVerify');
  if (btn) btn.disabled = true;
  try {
    const r = await SYNC.emailVerify(email, code);
    state.user = (r && r.user) || null;
    state.authError = '';
    refreshAuthUI();
    renderAuthModal();
    hideModal('#authModal');
    if (state.line) refreshRemote();
    renderCalib();
  } catch (e) {
    setAuthNote('登录失败：' + ((e && e.message) || e));
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function authLoginLocal() {
  const username = String(($('#authUsername') && $('#authUsername').value) || '').trim();
  const password = String(($('#authPassword') && $('#authPassword').value) || '');
  if (!username || !password) { setAuthNote('请输入用户名和密码'); return; }
  if (!SYNC || typeof SYNC.login !== 'function') { setAuthNote('本地登录服务未加载'); return; }
  if (state.turnstileSiteKey && !currentTurnstileToken('login')) { setAuthNote('请先完成人机验证'); return; }
  const btn = $('#authLogin');
  if (btn) btn.disabled = true;
  try {
    const r = await SYNC.login(username, password, currentTurnstileToken('login'));
    state.user = (r && r.user) || null;
    state.authError = '';
    refreshAuthUI();
    renderAuthModal();
    hideModal('#authModal');
    if (state.line) refreshRemote();
    renderCalib();
  } catch (e) {
    setAuthNote('登录失败：' + ((e && e.message) || e));
  } finally {
    if (btn) btn.disabled = false;
    resetTurnstile('login');
  }
}
async function authRegisterLocal() {
  const username = String(($('#authRegUsername') && $('#authRegUsername').value) || '').trim();
  const email = String(($('#authRegEmail') && $('#authRegEmail').value) || '').trim();
  const password = String(($('#authRegPassword') && $('#authRegPassword').value) || '');
  if (!username || !email || !password) { setAuthNote('请填写用户名、联系邮箱和密码'); return; }
  if (!SYNC || typeof SYNC.register !== 'function') { setAuthNote('本地注册服务未加载'); return; }
  if (state.turnstileSiteKey && !currentTurnstileToken('login')) { setAuthNote('请先完成人机验证'); return; }
  const btn = $('#authRegister');
  if (btn) btn.disabled = true;
  try {
    const r = await SYNC.register({ username, email, password, turnstileToken: currentTurnstileToken('login') });
    if (r && r.user) { state.user = r.user; state.authError = ''; }
    setAuthNote((r && r.message) || '注册成功，已自动登录。请用你自己的邮箱给管理员发确认邮件。');
    const rp = $('#authRegPassword'); if (rp) rp.value = '';
    const box = $('#authRegisterBox'); if (box) box.hidden = true;
    resetTurnstile('login');
    refreshAuthUI();
    renderAuthModal();
    if (state.line) refreshRemote();
    renderCalib();
    if (state.turnstileSiteKey) loadTurnstileScript().then((ok) => { if (ok) mountTurnstileWidget('login'); });
  } catch (e) {
    setAuthNote('注册失败：' + ((e && e.message) || e));
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function authLogout() {
  try { if (SYNC && SYNC.logout) await SYNC.logout(); } catch (e) {}
  state.user = null;
  state.profileUser = null;
  state.profileAvatarData = '';
  state.profileAvatarReset = false;
  state.authError = '';
  refreshAuthUI();
  renderAuthModal();
  if (state.line) refreshRemote();
  renderCalib();
}

function setProfileNote(msg) {
  const n = $('#profileNote');
  if (n) n.textContent = msg || '';
}
function setLogNote(msg) {
  const n = $('#logNote');
  if (n) n.textContent = msg || '';
}
function escLog(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function safeLogAvatar(url) {
  const s = String(url || '');
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s) && s.length <= 76000) return s;
  if (/^https:\/\/(?:lh3\.googleusercontent\.com|avatars\.githubusercontent\.com|pbs\.twimg\.com|q\.qlogo\.cn|thirdqq\.qlogo\.cn)\//i.test(s)) return s;
  return 'logo-full.png';
}
function formatLogTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date(n));
    const o = {};
    for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
    return o.month + '-' + o.day + ' ' + o.hour + ':' + o.minute;
  } catch { return new Date(n).toLocaleString(); }
}
function logActionLabel(action) {
  return action === 'correction' ? '校正' : (action === 'drop' ? '删班' : (action === 'restore' ? '恢复' : String(action || '')));
}
function eventLineName(ev) {
  const lines = (state.data && state.data.lines) || [];
  const l = lines.find((x) => String(x.id) === String(ev && ev.lineId));
  return (l && l.name) || (ev && ev.lineName) || ('线路 ' + ((ev && ev.lineId) || ''));
}
function logEventDesc(ev) {
  const action = String(ev && ev.action || '');
  const dep = Number(ev && ev.dep);
  const trip = (ev && ev.tripNo) || '';
  if (action === 'correction') {
    const sh = Number(ev.shift);
    const rs = Number(ev.resultShift);
    const cnt = Number(ev.resultCount) || 0;
    return '实际 ' + Number(ev.actualMin) + ' 分钟 · 模型 ' + Number(ev.baseEta) + ' 分钟' +
      ' · 偏移 ' + (sh >= 0 ? '+' : '') + sh.toFixed(1) + ' 分' +
      ' · 聚合 ' + (rs >= 0 ? '+' : '') + rs.toFixed(1) + ' 分（' + cnt + ' 条）' +
      (trip ? ' · 车次 ' + trip : '');
  }
  if (action === 'drop') {
    return '车次 ' + (trip || '—') + (Number.isFinite(dep) && dep > 0 ? ' · 发车 ' + fmtHM(dep) : '');
  }
  if (action === 'restore') {
    return '车次 ' + (trip || '—') + (ev && ev.refEventId ? ' · 已恢复记录 #' + ev.refEventId : '');
  }
  return '';
}
function renderLogList() {
  const list = $('#logList');
  if (!list) return;
  const items = state.logEvents || [];
  if (state.logLoading && !items.length) {
    list.innerHTML = '<div class="logEmpty">加载中…</div>';
  } else if (!items.length) {
    list.innerHTML = '<div class="logEmpty">暂无日志</div>';
  } else {
    const gate = writeGate('恢复');
    const disAuth = backupReadOnly() || (authRequired() && !state.authReady);
    list.innerHTML = items.map((ev) => {
      const actor = (ev && ev.actor) || {};
      const action = String(ev && ev.action || '');
      const canRestore = action === 'drop' && !ev.restored;
      const av = safeLogAvatar(actor.avatar);
      const mail = actor.maskedEmail ? '<span class="logMail">' + escLog(actor.maskedEmail) + '</span>' : '';
      const lineName = eventLineName(ev);
      const dir = ev.dirName || ev.dirTo || '';
      const station = ev.stationName || '';
      const serviceDate = ev.serviceDate || '';
      const desc = logEventDesc(ev);
      const restoreBtn = canRestore
        ? '<button class="ghostBtn logRestore" type="button" data-event="' + escLog(ev.id) + '"' +
          (disAuth ? ' disabled' : '') + ' title="' + escLog(gate || '恢复这班') + '">恢复</button>'
        : '';
      return '<article class="logItem" data-action="' + escLog(action) + '">' +
        '<img class="logAvatar" src="' + escLog(av) + '" alt="头像">' +
        '<div class="logBody">' +
          '<div class="logTop"><span class="logWho">' + escLog(actor.name || '用户') + '</span>' +
          mail + '<span class="logWhen">' + escLog(formatLogTime(ev.createdAt)) + '</span></div>' +
          '<div class="logLine"><span class="logAct ' + escLog(action) + '">' + escLog(logActionLabel(action)) + '</span>' +
          escLog(lineName) + ' · 往 ' + escLog(dir) + ' · ' + escLog(station) +
          (ev.express ? ' · 快车' : '') + (serviceDate ? ' · 服务日 ' + escLog(serviceDate) : '') + '</div>' +
          '<div class="logDesc">' + escLog(desc) + '</div>' +
        '</div>' + restoreBtn +
      '</article>';
    }).join('');
  }
  const more = $('#logMore');
  if (more) {
    more.hidden = !state.logHasMore || !!state.logLoading;
    more.disabled = !!state.logLoading;
    more.textContent = state.logLoading ? '加载中…' : '加载更多';
  }
  const empty = $('#logEmpty');
  if (empty) empty.hidden = !!(items.length || state.logLoading);
  const tv = $('#logTurnstile');
  if (tv) {
    const showTv = !!(authRequired() && isLoggedIn() && state.turnstileSiteKey && state.authConfig && state.authConfig.turnstile);
    tv.hidden = !showTv;
    if (showTv) {
      const lm = $('#logModal');
      if (!lm || !lm.hidden) mountTurnstileWidget('log');
    }
  }
}
async function loadLogs(reset) {
  if (!SYNC || typeof SYNC.events !== 'function') {
    state.logLoading = false;
    state.logEvents = [];
    state.logHasMore = false;
    renderLogList();
    setLogNote(SYNC && SYNC.enabled ? '共享服务不支持公开日志' : '共享服务未配置，暂无公开日志');
    return;
  }
  const seq = ++state.logSeq;
  if (reset) {
    state.logEvents = [];
    state.logNextBefore = null;
    state.logHasMore = false;
  }
  const lineSel = $('#logLine');
  const actSel = $('#logAction');
  const line = (lineSel && lineSel.value) || '';
  const action = (actSel && actSel.value) || '';
  state.logLine = line;
  state.logAction = action;
  state.logLoading = true;
  setLogNote('');
  renderLogList();
  try {
    const before = reset ? undefined : (state.logNextBefore || undefined);
    const r = await SYNC.events({ line, action, before, limit: 20 });
    if (seq !== state.logSeq) return;
    const items = Array.isArray(r && r.events) ? r.events : [];
    state.logEvents = reset ? items : state.logEvents.concat(items);
    state.logHasMore = !!(r && r.hasMore);
    state.logNextBefore = (r && r.nextBefore) || null;
    state.logLoading = false;
    renderLogList();
  } catch (e) {
    if (seq !== state.logSeq) return;
    state.logLoading = false;
    renderLogList();
    setLogNote('日志加载失败：' + ((e && e.message) || e));
  }
}
function openLogModal() {
  const sel = $('#logLine');
  if (sel && state.data && state.data.lines) {
    const cur = sel.value;
    sel.innerHTML = '<option value="">全部线路</option>' + state.data.lines.map((l) =>
      '<option value="' + escLog(l.id) + '">' + escLog(l.name) + '</option>').join('');
    if (cur) sel.value = cur;
  }
  const act = $('#logAction');
  if (act && state.logAction) act.value = state.logAction;
  showModal('#logModal');
  setLogNote('');
  loadLogs(true);
  if (state.turnstileSiteKey && authRequired() && isLoggedIn()) {
    loadTurnstileScript().then((ok) => { if (ok) mountTurnstileWidget('log'); });
  }
}
function closeLogModal() {
  state.logSeq++;
  hideModal('#logModal');
}
async function restoreLogEvent(eventId) {
  const gate = writeGate('恢复');
  if (gate) {
    setLogNote(gate);
    if (authRequired() && !isLoggedIn()) { hideModal('#logModal'); openAuthModal(); }
    return;
  }
  if (!SYNC || typeof SYNC.restore !== 'function') { setLogNote('共享服务未加载'); return; }
  const needT = turnstileRequiredForWrite();
  const token = needT ? currentTurnstileToken('log') : '';
  if (needT && !token) { setLogNote('请先完成下方人机验证（Turnstile）'); return; }
  let ok = false;
  try {
    await SYNC.restore(Number(eventId), token);
    ok = true;
    state.remoteSeq = (state.remoteSeq || 0) + 1;
    if (state.line) await refreshRemote();
  } catch (e) {
    const msg = (e && e.message) || '恢复失败';
    const status = Number(e && e.status) || 0;
    const code = (e && e.code) || '';
    if (status === 401 || code === 'AUTH_REQUIRED') { state.user = null; refreshAuthUI(); }
    setLogNote('恢复失败：' + msg);
  } finally {
    if (needT) resetTurnstile('log');
  }
  if (ok) {
    setLogNote('已恢复删班');
    await loadLogs(true);
    setLogNote('已恢复删班');
  }
}
function askConfirm(title, text, okLabel) {
  return new Promise((resolve) => {
    if (state.confirmResolver) { const old = state.confirmResolver; state.confirmResolver = null; old(false); }
    state.confirmResolver = resolve;
    const t = $('#confirmTitle'); if (t) t.textContent = title || '确认';
    const x = $('#confirmText'); if (x) x.textContent = text || '';
    const b = $('#confirmOk'); if (b) b.textContent = okLabel || '确定';
    showModal('#confirmModal');
  });
}
function resolveConfirm(ok) {
  const r = state.confirmResolver;
  state.confirmResolver = null;
  hideModal('#confirmModal');
  if (r) r(!!ok);
}
function compressAvatarFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(png|jpeg|webp)$/i.test(String(file.type || ''))) {
      reject(new Error('头像需为 PNG/JPEG/WebP 图片'));
      return;
    }
    if (Number(file.size) > 2 * 1024 * 1024) { reject(new Error('头像原图不要超过 2MB')); return; }
    if (typeof FileReader === 'undefined' || typeof Image === 'undefined') { reject(new Error('当前浏览器无法处理图片')); return; }
    const fr = new FileReader();
    fr.onerror = () => reject(new Error('读取头像失败'));
    fr.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('头像解析失败'));
      img.onload = () => {
        try {
          const sizes = [128, 96, 64];
          const qualities = [0.82, 0.68, 0.54, 0.4];
          for (const s of sizes) {
            const c = document.createElement('canvas');
            c.width = s; c.height = s;
            const ctx = c.getContext('2d');
            if (!ctx) continue;
            const scale = Math.max(s / img.width, s / img.height);
            const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
            ctx.drawImage(img, Math.round((s - w) / 2), Math.round((s - h) / 2), w, h);
            for (const q of qualities) {
              const url = c.toDataURL('image/jpeg', q);
              if (url.length <= 68000) { resolve(url); return; }
            }
          }
          reject(new Error('头像压缩后仍超过 50KB，请换一张小一点的图片'));
        } catch (e) { reject(new Error('头像处理失败')); }
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
async function onProfileAvatarFileChange(e) {
  const file = e && e.target && e.target.files && e.target.files[0];
  if (!file) return;
  setProfileNote('正在处理头像…');
  try {
    const url = await compressAvatarFile(file);
    state.profileAvatarData = url;
    state.profileAvatarReset = false;
    const av = $('#profileAvatar');
    if (av) av.src = url;
    setProfileNote('头像已选好，点“保存资料”生效');
  } catch (err) {
    setProfileNote((err && err.message) || '头像处理失败');
  }
}
function resetProfileAvatar() {
  state.profileAvatarData = '';
  state.profileAvatarReset = true;
  const av = $('#profileAvatar');
  if (av) av.src = 'logo-full.png';
  setProfileNote('保存后恢复默认头像');
}
async function saveProfile() {
  const gate = writeGate('资料');
  if (gate) { setProfileNote(gate); return; }
  if (!SYNC || typeof SYNC.profile !== 'function') { setProfileNote('共享服务未加载'); return; }
  const user = state.user || {};
  const nameEl = $('#profileName');
  const rawName = nameEl ? String(nameEl.value || '').trim() : '';
  if (!rawName || rawName.length > 24 || /[\u0000-\u001f\u007f<>]/.test(rawName)) {
    setProfileNote('昵称需为 1–24 个字符，且不能包含控制字符或尖括号');
    return;
  }
  const payload = {};
  if (rawName !== (user.name || '')) payload.name = rawName;
  if (state.profileAvatarData) payload.avatarData = state.profileAvatarData;
  else if (state.profileAvatarReset) payload.avatarReset = true;
  if (!payload.name && !payload.avatarData && !payload.avatarReset) {
    setProfileNote('没有要保存的修改');
    return;
  }
  const needT = turnstileRequiredForWrite();
  const token = needT ? currentTurnstileToken('profile') : '';
  if (needT && !token) { setProfileNote('请先完成上方人机验证（Turnstile）'); return; }
  payload.turnstileToken = token;
  const btn = $('#profileSave');
  if (btn) btn.disabled = true;
  setProfileNote('正在保存…');
  try {
    const r = await SYNC.profile(payload);
    state.user = (r && r.user) || state.user;
    state.profileAvatarData = '';
    state.profileAvatarReset = false;
    const pf = $('#profileName');
    if (pf && state.user) pf.value = state.user.name || '';
    const av = $('#profileAvatar');
    if (av && state.user) av.src = state.user.avatar || 'logo-full.png';
    setProfileNote('资料已保存');
    refreshAuthUI();
    renderCalib();
    if (state.line) refreshRemote();
  } catch (e) {
    const msg = (e && e.message) || '保存失败';
    const status = Number(e && e.status) || 0;
    const code = (e && e.code) || '';
    if (status === 401 || code === 'AUTH_REQUIRED') { state.user = null; refreshAuthUI(); }
    setProfileNote('保存失败：' + msg);
  } finally {
    if (btn) btn.disabled = false;
    if (needT) resetTurnstile('profile');
  }
}

/* ---------- 小工具 ---------- */
function fmtHM(min) {
  // 与站台屏一致：到站/发车钟点按分钟截断，不四舍五入。
  const t = ((Math.floor(min) % 1440) + 1440) % 1440;
  const h = Math.floor(t / 60), m = t % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}
function fmtHMS(min) {
  const total = Math.round(min * 60);
  const sec = ((total % 60) + 60) % 60;
  const t = ((Math.floor(total / 60) % 1440) + 1440) % 1440;
  const h = Math.floor(t / 60), m = t % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}
function fmtClock(d) {
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
}
function fmtDateCN(d) {
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
function windName(deg) {
  const a = ['北','东北','东','东南','南','西南','西','西北'];
  return a[Math.round(((deg || 0) % 360) / 45) % 8];
}
function beaufort(kmh) {
  const v = kmh || 0;
  if (v < 1) return 0; if (v < 6) return 1; if (v < 12) return 2; if (v < 20) return 3;
  if (v < 29) return 4; if (v < 39) return 5; if (v < 50) return 6; if (v < 62) return 7;
  if (v < 75) return 8; if (v < 89) return 9; if (v < 103) return 10; return 11;
}
async function refreshWeather() {
  try {
    const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=23.13&longitude=113.26&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m&timezone=Asia%2FShanghai', { cache: 'no-store' });
    const j = await r.json();
    const c = j.current || {};
    state.weather = {
      temp: c.temperature_2m,
      humidity: c.relative_humidity_2m,
      wind: windName(c.wind_direction_10m) + '风 ' + beaufort(c.wind_speed_10m) + '级',
    };
  } catch {}
}
function nowSim() {
  if (!state.timeOverride && state.speed === 1) return new Date();
  return new Date(state.baseSim + (Date.now() - state.baseReal) * state.speed);
}
function simMinutes(d) { return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60; }
function fmtSpeed(s) { return Number.isInteger(s) ? String(s) : String(Math.round(s * 10) / 10); }
function setSpeed(s) {
  s = Number(s);
  if (!Number.isFinite(s) || s <= 0) return false;
  s = clamp(s, 0.5, 3600);
  const cur = nowSim();
  state.baseSim = cur.getTime();
  state.baseReal = Date.now();
  state.speed = s;
  const b = $('#speedBtn');
  if (b) {
    b.textContent = fmtSpeed(s) + '×';
    b.classList.toggle('active', s !== 1);
    b.title = '倍速 ' + fmtSpeed(s) + '×（点击自定义）';
  }
  tick(true);
  return true;
}
function currentTimeInput() {
  const n = nowSim();
  return String(n.getHours()).padStart(2, '0') + ':' + String(n.getMinutes()).padStart(2, '0');
}
function jumpToTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return false;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return false;
  const real = new Date();
  const t = new Date(real.getFullYear(), real.getMonth(), real.getDate(), h, mi, 0, 0);
  state.timeOverride = true;
  state.baseSim = t.getTime();
  state.baseReal = Date.now();
  state.day = dayTypeOf(t);
  depCache.clear();
  state.lastPanelSec = -1;
  applyLineGate(false);
  tick(true);
  return true;
}
function resetToNow() {
  state.timeOverride = false;
  state.baseSim = Date.now();
  state.baseReal = Date.now();
  state.day = dayTypeOf(new Date());
  depCache.clear();
  state.lastPanelSec = -1;
  applyLineGate(false);
  setSpeed(1);
}
function dayTypeOf(d) { const w = d.getDay(); return w === 0 || w === 6 ? 'weekend' : 'weekday'; }
function themeMedia() {
  return (typeof window !== 'undefined' && typeof window.matchMedia === 'function')
    ? window.matchMedia('(prefers-color-scheme: dark)') : null;
}
function readTheme() {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_KEY) : '';
    return THEME_MODES.includes(v) ? v : 'system';
  } catch { return 'system'; }
}
function applyTheme(mode, persist) {
  const t = THEME_MODES.includes(mode) ? mode : 'system';
  state.theme = t;
  const mq = themeMedia();
  const dark = t === 'dark' || (t === 'system' && !!(mq && mq.matches));
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (root) {
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.setAttribute('data-theme-mode', t);
  }
  const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="theme-color"]') : null;
  if (meta) meta.setAttribute('content', dark ? '#0b0f14' : '#ffffff');
  const btn = $('#themeBtn');
  if (btn) {
    const label = t === 'system' ? '跟随' : t === 'light' ? '浅色' : '深色';
    btn.textContent = label;
    btn.title = '颜色模式：' + (t === 'system' ? '跟随系统' : label) + '（点击切换）';
    btn.setAttribute('aria-label', '颜色模式：' + label);
  }
  if (persist) {
    try { localStorage.setItem(THEME_KEY, t); } catch {}
  }
  return t;
}
function cycleTheme() {
  const idx = THEME_MODES.indexOf(state.theme);
  return applyTheme(THEME_MODES[(idx + 1) % THEME_MODES.length], true);
}
function initTheme() {
  applyTheme(readTheme(), false);
  const mq = themeMedia();
  if (!mq) return;
  const onChange = () => { if (state.theme === 'system') applyTheme('system', false); };
  if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
  else if (typeof mq.addListener === 'function') mq.addListener(onChange);
}
function todayKey(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function readCalib() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(CALIB_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || o.date !== todayKey() || !o.lines) {
      localStorage.removeItem(CALIB_KEY);
      return null;
    }
    return o;
  } catch { return null; }
}
function saveCalib() {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!state.calib) localStorage.removeItem(CALIB_KEY);
    else localStorage.setItem(CALIB_KEY, JSON.stringify(state.calib));
  } catch {}
}
function dropCalibStorage() {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(CALIB_KEY); } catch {}
}

/* ---------- 删班：本机 + 共享 ---------- */
function readDrops() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(DROPS_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || o.date !== todayKeyShanghai() || !o.lines) {
      localStorage.removeItem(DROPS_KEY);
      return null;
    }
    return o;
  } catch { return null; }
}
function saveDrops() {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!state.drops) localStorage.removeItem(DROPS_KEY);
    else localStorage.setItem(DROPS_KEY, JSON.stringify(state.drops));
  } catch {}
}
function ensureDrops() {
  const date = todayKeyShanghai();
  if (!state.drops || state.drops.date !== date) state.drops = { date, lines: {} };
  if (!state.drops.lines) state.drops.lines = {};
  const id = String(state.line.id);
  const rec = state.drops.lines[id] || (state.drops.lines[id] = { name: state.line.name, dirs: {} });
  rec.name = state.line.name;
  if (!rec.dirs) rec.dirs = {};
  return rec;
}
function localDrops(dir) {
  if (!dir || !state.line || !state.drops) return [];
  const rec = state.drops.lines && state.drops.lines[String(state.line.id)];
  if (!rec || !rec.dirs) return [];
  return rec.dirs[dirKey(dir)] || [];
}
function remoteDrops(dir) {
  if (!dir || !state.line || !state.remote) return [];
  if (state.remote.lineId !== String(state.line.id)) return [];
  const it = state.remote.dirs && state.remote.dirs[dirKey(dir)];
  return it && Array.isArray(it.drops) ? it.drops : [];
}
function allDrops(dir) {
  return localDrops(dir).concat(remoteDrops(dir));
}
function sameDrop(d, tripNo, baseDep) {
  const dTrip = String(d.tripNo || '');
  if (tripNo && dTrip && !tripNo.startsWith('@') && !dTrip.startsWith('@')) return dTrip === tripNo;
  return Math.abs(Number(d.dep) - baseDep) < 0.02;
}
function isDroppedTrip(dir, dep, tripNo) {
  const baseDep = Number(dep) - dirShift(dir);
  return allDrops(dir).some((d) => sameDrop(d, tripNo ? String(tripNo) : '', baseDep));
}
function updateRemoteDrops(dir, r) {
  if (!dir || !state.line) return;
  const key = dirKey(dir);
  const remote = ensureRemote();
  const old = remote.dirs[key] || {};
  const next = Object.assign({}, old);
  const drops = (r && Array.isArray(r.drops)) ? r.drops : [];
  if (drops.length) next.drops = drops;
  else delete next.drops;
  if (Number(next.count) > 0 || (next.drops && next.drops.length)) remote.dirs[key] = next;
  else delete remote.dirs[key];
}
function dropTrip(dir, item) {
  const line = state.line;
  const st = line && line.stations[state.station];
  if (!line || !dir || !item || !st) return { ok: false, error: '没有可删除的班次' };
  const gate = writeGate('删班');
  if (gate) return { ok: false, error: gate, needAuth: authRequired() };
  let tripDir = (item.d && (item.d.baseTo || item.d.to)) ? item.d : dir;
  if (!(item.d && (item.d.baseTo || item.d.to)) && (item.express || (item.d && item.d.express)) && dir.expDirs && dir.expDirs.length) {
    tripDir = dir.expDirs.find((e) => (e.baseTo || e.to) === dir.to) || dir.expDirs[0];
  }
  const tripNo = (item.d && item.d.tripNo) ? String(item.d.tripNo) : ((tripDir && tripDir.tripNo) ? String(tripDir.tripNo) : '');
  const baseDep = Math.round((Number(item.dep) - dirShift(tripDir)) * 1000) / 1000;
  const key = dirKey(tripDir);

  if (authRequired()) {
    const needT = turnstileRequiredForWrite();
    const token = needT ? currentTurnstileToken('write') : '';
    if (needT && !token) {
      resetTurnstile('write');
      return { ok: false, error: '请先完成下方人机验证（Turnstile）' };
    }
    state.remoteSeq = (state.remoteSeq || 0) + 1;
    return (async () => {
      try {
        const r = await SYNC.post({
          lineId: String(line.id),
          lineName: line.name,
          dirTo: key,
          dirName: tripDir.to,
          express: !!tripDir.express,
          stationName: st.name,
          serviceDate: todayKeyShanghai(),
          stationIdx: state.station,
          drop: true,
          tripNo: tripNo || ('@' + baseDep.toFixed(3)),
          dep: baseDep,
          turnstileToken: token,
        });
        if (!state.line || String(state.line.id) !== String(line.id)) {
          return { ok: true, shared: true, dir: tripDir.to, tripNo, dep: baseDep };
        }
        updateRemoteDrops(tripDir, r);
        depCache.clear();
        state.lastPanelSec = -1;
        updateTrains(nowSim());
        renderPanel(true);
        return { ok: true, dir: tripDir.to, tripNo, dep: baseDep, shared: true };
      } catch (e) {
        const msg = (e && e.message) || '共享删班失败';
        const status = Number(e && e.status) || 0;
        const code = (e && e.code) || '';
        if (status === 401 || code === 'AUTH_REQUIRED') {
          state.user = null;
          refreshAuthUI();
        }
        if (status === 401 || status === 403 || code === 'AUTH_REQUIRED' || code === 'TURNSTILE_FAILED') {
          state.remoteError = msg;
          renderCalib();
          return { ok: false, error: msg, needAuth: status === 401 || code === 'AUTH_REQUIRED' };
        }
        state.remoteError = msg;
        if (!status) {
          const rec = ensureDrops();
          const arr = rec.dirs[key] || (rec.dirs[key] = []);
          if (!arr.some((d) => sameDrop(d, tripNo, baseDep))) {
            arr.push({ tripNo, dep: baseDep, at: Date.now(), station: st.name });
          }
          saveDrops();
          depCache.clear();
          state.lastPanelSec = -1;
          updateTrains(nowSim());
          renderPanel(true);
          renderCalib();
          return { ok: true, dir: tripDir.to, tripNo, dep: baseDep, shared: false, warning: '共享删班失败（' + msg + '），已先按本机删班' };
        }
        renderCalib();
        return { ok: false, error: msg };
      } finally {
        if (needT) resetTurnstile('write');
      }
    })();
  }

  const rec = ensureDrops();
  const arr = rec.dirs[key] || (rec.dirs[key] = []);
  if (!arr.some((d) => sameDrop(d, tripNo, baseDep))) {
    arr.push({ tripNo, dep: baseDep, at: Date.now(), station: st.name });
  }
  saveDrops();
  depCache.clear();
  state.lastPanelSec = -1;
  updateTrains(nowSim());
  renderPanel(true);
  if (syncEnabled()) {
    // 让提交期间已经发出的轮询结果失效，避免旧快照把刚删的班次盖回来。
    state.remoteSeq = (state.remoteSeq || 0) + 1;
    SYNC.post({
      lineId: String(line.id),
      lineName: line.name,
      dirTo: key,
      dirName: tripDir.to,
      express: !!tripDir.express,
      stationName: st.name,
      serviceDate: todayKeyShanghai(),
      stationIdx: state.station,
      drop: true,
      tripNo: tripNo || ('@' + baseDep.toFixed(3)),
      dep: baseDep,
    }).then((r) => {
      if (!state.line || String(state.line.id) !== String(line.id)) return;
      updateRemoteDrops(tripDir, r);
      depCache.clear();
      state.lastPanelSec = -1;
      updateTrains(nowSim());
      renderPanel(true);
    }).catch((e) => {
      state.remoteError = (e && e.message) ? e.message : '共享删班失败';
      renderCalib();
    });
  }
  return { ok: true, dir: tripDir.to, tripNo, dep: baseDep, shared: syncEnabled() };
}

/* ---------- 发车时刻 ---------- */
function headwayAt(segs, t) {
  let h = segs.length ? segs[0][1] : 5;
  for (const [st, v] of segs) { if (t + 1e-6 >= st) h = v; else break; }
  return Math.max(1.2, h);
}
function dirKey(dir) {
  return (dir.baseTo || dir.to) + (dir.express ? '|E' : '');
}
function dirCalib(dir) {
  if (!dir || !state.line || !state.calib || state.calib.date !== todayKey(nowSim())) return null;
  const rec = state.calib.lines && state.calib.lines[String(state.line.id)];
  if (!rec || !rec.dirs) return null;
  const it = rec.dirs[dirKey(dir)];
  return it || null;
}
function ensureRemote() {
  const date = todayKeyShanghai();
  const lineId = state.line ? String(state.line.id) : '';
  if (!state.remote || state.remote.date !== date || state.remote.lineId !== lineId) {
    state.remote = { date, lineId, dirs: {} };
  }
  if (!state.remote.dirs) state.remote.dirs = {};
  return state.remote;
}
function remoteFor(dir) {
  if (!dir || !state.line || !state.remote) return null;
  if (state.remote.lineId !== String(state.line.id)) return null;
  const it = state.remote.dirs && state.remote.dirs[dirKey(dir)];
  return it && Number(it.count) > 0 && Number.isFinite(Number(it.shift)) ? it : null;
}
function dirShift(dir) {
  const remote = remoteFor(dir);
  if (remote) return Number(remote.shift) || 0;
  const it = dirCalib(dir);
  return it && Number.isFinite(it.shift) ? it.shift : 0;
}
function dirAnchor(dir, stationIdx) {
  // 共享校正是整条方向的中位平移，不做单站锚定；本机校正才做锚定。
  if (remoteFor(dir)) return -Infinity;
  const it = dirCalib(dir);
  if (!it || !Number.isFinite(it.anchor)) return -Infinity;
  if (it.stationIdx != null && Number(it.stationIdx) !== Number(stationIdx)) return -Infinity;
  return it.anchor;
}

/* 普通车按发车间隔生成，快车按公开时刻表插入；两套数据没有共同的运行图约束。
   同一方向、同一停靠站的到站时间如果贴得太近，就把普通车整体前后挪开，
   快车时刻保持不动（公开时刻更可信）。只影响普通车，最多挪 2 分钟。 */
const MIN_EXPRESS_GAP = 2.0;

/* 没有逐班图的线路，周末默认按工作日排；带 weekendOwn 的线路（22 号线）使用自己的周末间隔。 */
function fallbackDay(dir) {
  if (state.day === 'weekend' && dir && dir.weekendOwn) return 'weekend';
  return state.day === 'weekend' ? 'weekday' : state.day;
}

function spaceLocalDeps(dir, deps) {
  if (dir.express || !dir.expDirs || !dir.expDirs.length || !state.line) return deps;
  const exps = [];
  for (const ed of dir.expDirs) {
    const list = ed.depsExplicit
      ? (ed.depsExplicit[fallbackDay(ed)] || ed.depsExplicit.weekday || [])
      : [];
    for (const dep of list) exps.push({ ed, dep });
  }
  if (!exps.length) return deps;
  const shared = [];
  for (let j = 1; j < dir.order.length; j++) {
    const st = state.line.stations[dir.order[j]];
    if (!st) continue;
    const hits = [];
    for (const ed of dir.expDirs) {
      if (!ed.stopSet.has(st.name)) continue;
      const k = ed.order.indexOf(dir.order[j]);
      if (k >= 0) hits.push({ ed, k });
    }
    if (hits.length) shared.push({ j, hits });
  }
  if (!shared.length) return deps;
  return deps.map((dep0) => {
    let dep = dep0;
    for (let pass = 0; pass < 6; pass++) {
      let moved = false;
      for (const x of exps) {
        for (const cell of shared) {
          const hit = cell.hits.find((h) => h.ed === x.ed);
          if (!hit) continue;
          const a = dep + dir.offsets[cell.j] - dwellBase(dir, cell.j);
          const b = x.dep + x.ed.offsets[hit.k] - dwellBase(x.ed, hit.k);
          const diff = a - b;
          if (Math.abs(diff) < MIN_EXPRESS_GAP - 1e-6) {
            dep += diff < 0 ? -(MIN_EXPRESS_GAP - Math.abs(diff)) : (MIN_EXPRESS_GAP - Math.abs(diff));
            moved = true;
            break;
          }
        }
        if (moved) break;
      }
      if (!moved) break;
    }
    return dep;
  });
}

function isNewLineOpenDay() {
  const line = state.line;
  if (!line || !line.openAt) return false;
  return todayKeyShanghai(nowSim()) === todayKeyShanghai(new Date(line.openAt));
}
function depsFor(dir, opts = {}) {
  const base = !!(opts && opts.base);
  const shift = base ? 0 : dirShift(dir);
  const openDay = isNewLineOpenDay();
  const key = (dir.express ? 'E|' : 'L|') + state.line.id + '|' + (dir.tt ? 'T' + dir.tripNo + '|' : '') + dir.to + '|' + state.day + '|D' + todayKeyShanghai(nowSim()) + (openDay ? '|OPENDAY' : '') + '|S' + shift.toFixed(3);
  if (depCache.has(key)) return depCache.get(key);
  if (dir.depsExplicit) {
    let out = (dir.depsExplicit[fallbackDay(dir)] || dir.depsExplicit.weekday || []).slice();
    if (shift) out = out.map((v) => v + shift);
    depCache.set(key, out);
    return out;
  }
  const segs = dir.hw[fallbackDay(dir)] || dir.hw.weekday || [[0, 5]];
  const out = [];
  // 2026-12-30 开通首日 12:00 起载客；此前不发车
  let t = openDay ? Math.max(dir.first, 720) : dir.first;
  while (t <= dir.last + 1e-6 && out.length < 900) {
    out.push(t + shift);
    t += headwayAt(segs, t);
  }
  const spaced = spaceLocalDeps(dir, out).sort((a, b) => a - b);
  depCache.set(key, spaced);
  return spaced;
}

function depFirst(dir) {
  if (ttUsable(dir)) return Math.min(...dir.ttTrips.map((t) => t.first)) + dirShift(dir);
  return dir.first + dirShift(dir);
}
function depLast(dir) {
  if (ttUsable(dir)) return Math.max(...dir.ttTrips.map((t) => t.first)) + dirShift(dir);
  return dir.last + dirShift(dir);
}

/* ---------- 实际校正 ---------- */
function calibRecord() {
  if (!state.calib || state.calib.date !== todayKey(nowSim())) state.calib = { date: todayKey(nowSim()), lines: {} };
  if (!state.calib.lines) state.calib.lines = {};
  const id = String(state.line.id);
  const rec = state.calib.lines[id] || (state.calib.lines[id] = { name: state.line.name, dirs: {} });
  rec.name = state.line.name;
  if (!rec.dirs) rec.dirs = {};
  return rec;
}

function collectArrivals(d, stationIdx, nowMin, limit, base, only) {
  const line = state.line;
  const st = line && line.stations[stationIdx];
  if (!st || !d) return [];
  if (lineEffect(line.name)) return [];
  if (stationEffect(line.name, st.name)) return [];
  if (only === 'express' && !d.express) return [];
  if (only === 'local' && d.express) return [];
  if (d.express && !d.stopSet.has(st.name)) return [];
  const j = d.order.indexOf(stationIdx);
  if (j < 0) return [];
  const anchor = base ? -Infinity : dirAnchor(d, stationIdx);
  const out = [];
  let n = 0;
  for (const dep of depsFor(d, base ? { base: true } : {})) {
    if (isDroppedTrip(d, dep, d.tripNo)) continue;
    const dw = dwellWith(d, dep, j, base);
    const offs = offsetsOf(d, dep, base);
    const at = dep + (offs[j] || 0) - dw;
    const leave = at + dw;
    if (leave >= nowMin - 0.05 && at >= anchor - 0.05) {
      out.push({ dep, at, leave, d, j, dw });
      if (++n >= limit) break;
    }
  }
  return out;
}

function nextArrivalsAt(dir, stationIdx, nowMin, limit = 3, opts = {}) {
  const line = state.line;
  if (!line || !dir) return [];
  const st = line.stations[stationIdx];
  if (!st) return [];
  const base = !!(opts && opts.base);
  const only = opts && opts.only;
  const out = [];
  const variants = ttVariantsFor(dir).filter((d) => {
    if (only === 'express') return !!d.express;
    if (only === 'local') return !d.express;
    return true;
  });
  for (const d of variants) out.push(...collectArrivals(d, stationIdx, nowMin, limit, base, only));
  out.sort((a, b) => a.at - b.at);
  return out.slice(0, limit);
}

function calibrationInput(dirIndex, actualMin, stationIdx, isExpress, pickIndex = 0) {
  const line = state.line;
  if (!line) return { ok: false, error: '没有选中线路' };
  const dir = line.dirs[Number(dirIndex)];
  if (!dir) return { ok: false, error: '方向无效' };
  const st = line.stations[stationIdx];
  if (!st) return { ok: false, error: '站点无效' };
  const actual = Math.round(Number(actualMin) * 10) / 10;
  if (!Number.isFinite(actual) || actual < 0 || actual > 30) return { ok: false, error: '请输入 0–30 分钟' };
  const nowMin = simMinutes(nowSim());
  const only = isExpress ? 'express' : '';
  const pool = nextArrivalsAt(dir, stationIdx, nowMin, 3, only ? { only } : {});
  const pick = pool[Number(pickIndex) || 0];
  if (!pick) return { ok: false, error: isExpress ? '该方向接下来 3 班没有快车' : '该方向接下来没有可校正的列车' };
  const targetDir = pick.d;
  if (isExpress && !targetDir.express) return { ok: false, error: '选中的不是快车' };
  const oldShift = dirShift(targetDir);
  const basePick = Object.assign({}, pick, { at: pick.at - oldShift, dep: pick.dep - oldShift, leave: pick.leave - oldShift });
  return {
    ok: true, line, dir, targetDir, picked: pick, basePick, pickIndex: Number(pickIndex) || 0,
    isExpress: !!targetDir.express, st, actual, stationIdx: Number(stationIdx), nowMin,
  };
}

function refreshAfterCalib() {
  depCache.clear();
  state.lastPanelSec = -1;
  updateTrains(nowSim());
  renderPanel(true);
  renderCalib();
}

function clearLocalDir(dir, line) {
  if (!state.calib || !state.calib.lines) return;
  const lid = String(line.id);
  const rec = state.calib.lines[lid];
  if (!rec || !rec.dirs) return;
  delete rec.dirs[dirKey(dir)];
  if (!Object.keys(rec.dirs).length) delete state.calib.lines[lid];
  if (!Object.keys(state.calib.lines).length) { state.calib = null; dropCalibStorage(); }
  else saveCalib();
}

function commitLocalCalibration(p) {
  const next = p.picked;
  if (!next) return { ok: false, error: '没有选中的列车' };
  const modelEta = Math.max(0, Math.round((next.at - p.nowMin) * 10) / 10);
  const oldShift = dirShift(p.targetDir);
  let shift = Math.round((oldShift + p.actual - modelEta) * 10) / 10;
  shift = clamp(shift, -30, 30);
  if (Math.abs(shift) < 0.05) shift = 0;
  const rec = calibRecord();
  const anchor = Math.round((p.nowMin + p.actual) * 10) / 10;
  rec.dirs[dirKey(p.targetDir)] = { shift, anchor, stationIdx: p.stationIdx, station: p.st.name, at: Date.now(), actual: p.actual, model: modelEta, express: !!p.isExpress };
  rec.updated = Date.now();
  saveCalib();
  refreshAfterCalib();
  return { ok: true, shared: false, shift, modelEta, actual: p.actual, dir: p.targetDir.to, station: p.st.name, express: !!p.isExpress, pickIndex: p.pickIndex };
}

async function submitSharedCalibration(p) {
  const next = p.basePick;
  if (!next) return { ok: false, error: '找不到选中列车对应的基准班次' };
  const baseEta = Math.round((next.at - p.nowMin) * 10) / 10;
  const key = dirKey(p.targetDir);
  const needT = turnstileRequiredForWrite();
  const token = needT ? currentTurnstileToken('write') : '';
  if (needT && !token) {
    resetTurnstile('write');
    return { ok: false, error: '请先完成下方人机验证（Turnstile）' };
  }
  try {
    const r = await SYNC.post({
      lineId: String(p.line.id),
      lineName: p.line.name,
      dirTo: key,
      dirName: p.targetDir.to,
      express: !!p.isExpress,
      tripNo: (p.basePick && p.basePick.d && p.basePick.d.tripNo) ? String(p.basePick.d.tripNo) : '',
      dep: Math.max(0, Math.min(1800, Number(p.basePick && p.basePick.dep) || 0)),
      stationName: p.st.name,
      serviceDate: todayKeyShanghai(),
      stationIdx: p.stationIdx,
      baseEta: Math.min(180, baseEta),
      actualMin: p.actual,
      turnstileToken: token,
    });
    const count = Number(r && r.count) || 0;
    const shift = Number(r && r.shift);
    if (!(count > 0) || !Number.isFinite(shift)) throw new Error('共享服务没有返回有效校正');
    // 让提交期间已经发出的轮询结果失效，避免旧聚合把刚写入的校正盖回去。
    state.remoteSeq = (state.remoteSeq || 0) + 1;
    const remote = ensureRemote();
    remote.dirs[key] = Object.assign({}, remote.dirs[key] || {}, {
      shift,
      count,
      updatedAt: Number(r.updatedAt) || Date.now(),
      windowMin: Number(r.windowMin) || 45,
    });
    state.remoteError = '';
    clearLocalDir(p.targetDir, p.line);
    refreshAfterCalib();
    return {
      ok: true, shared: true, shift: remote.dirs[key].shift, count: remote.dirs[key].count,
      actual: p.actual, dir: p.targetDir.to, station: p.st.name, express: !!p.isExpress, pickIndex: p.pickIndex,
    };
  } catch (e) {
    const msg = (e && e.message) ? e.message : '共享服务异常';
    const status = Number(e && e.status) || 0;
    const code = (e && e.code) || '';
    if (status === 401 || code === 'AUTH_REQUIRED') {
      state.user = null;
      refreshAuthUI();
    }
    if (status === 401 || status === 403 || code === 'AUTH_REQUIRED' || code === 'TURNSTILE_FAILED') {
      state.remoteError = msg;
      renderCalib();
      return { ok: false, error: msg, needAuth: status === 401 || code === 'AUTH_REQUIRED' };
    }
    state.remoteError = msg;
    if (remoteFor(p.targetDir)) {
      renderCalib();
      return { ok: false, error: '共享提交失败：' + msg + '（当前仍用已有共享校正）' };
    }
    if (!status) {
      if (authRequired() && !isLoggedIn()) {
        renderCalib();
        return { ok: false, error: msg, needAuth: true };
      }
      const local = commitLocalCalibration(p);
      if (local.ok) local.warning = '共享提交失败（' + msg + '），已先按本机校正';
      else local.error = '共享提交失败：' + msg + '；' + local.error;
      return local;
    }
    renderCalib();
    return { ok: false, error: '共享提交失败：' + msg };
  } finally {
    if (needT) resetTurnstile('write');
  }
}

function applyCalibration(dirIndex, actualMin, stationIdx = state.station, isExpress = false, pickIndex = 0) {
  const gate = writeGate('校正');
  if (gate) return { ok: false, error: gate, needAuth: authRequired() || backupReadOnly() };
  const p = calibrationInput(dirIndex, actualMin, stationIdx, isExpress, pickIndex);
  if (!p.ok) return p;
  if (syncEnabled()) return submitSharedCalibration(p);
  return commitLocalCalibration(p);
}

function clearCalibration() {
  const line = state.line;
  if (!line) return;
  if (state.calib && state.calib.lines) {
    delete state.calib.lines[String(line.id)];
    if (!Object.keys(state.calib.lines).length) { state.calib = null; dropCalibStorage(); }
    else saveCalib();
  }
  depCache.clear();
  state.lastPanelSec = -1;
  updateTrains(nowSim());
  renderPanel(true);
  renderCalib();
}

async function refreshRemote() {
  if (!syncEnabled() || !state.line) return null;
  const line = state.line;
  const seq = (state.remoteSeq || 0) + 1;
  state.remoteSeq = seq;
  const date = todayKeyShanghai();
  const keys = [];
  for (const d of line.dirs) {
    for (const v of calibVariants(d)) {
      const k = dirKey(v);
      if (!keys.includes(k)) keys.push(k);
    }
  }
  const prev = (state.remote && state.remote.date === date && state.remote.lineId === String(line.id))
    ? state.remote : { date, lineId: String(line.id), dirs: {} };
  const next = { date, lineId: String(line.id), dirs: Object.assign({}, prev.dirs) };
  const results = await Promise.all(keys.map((k) =>
    SYNC.get(line.id, k, date).then((v) => ({ k, v })).catch((e) => ({ k, error: e }))));
  if (state.remoteSeq !== seq || state.line !== line) return null;
  let changed = false;
  const errs = [];
  for (const x of results) {
    if (x.error) { errs.push(x.error.message || String(x.error)); continue; }
    const v = x.v || {};
    const old = next.dirs[x.k] || {};
    const count = Number(v.count) || 0;
    const drops = Array.isArray(v.drops) ? v.drops : [];
    if (count > 0 || drops.length) {
      const candidate = {
        shift: count > 0 ? (Number(v.shift) || 0) : (Number(old.shift) || 0),
        count,
        updatedAt: Number(v.updatedAt) || Number(old.updatedAt) || 0,
        windowMin: Number(v.windowMin) || 45,
      };
      if (drops.length) candidate.drops = drops;
      if (!old || old.shift !== candidate.shift || old.count !== candidate.count ||
          JSON.stringify(old.drops || []) !== JSON.stringify(candidate.drops || [])) changed = true;
      next.dirs[x.k] = candidate;
    } else if (next.dirs[x.k]) {
      delete next.dirs[x.k];
      changed = true;
    }
  }
  state.remote = next;
  state.remoteError = errs[0] || '';
  if (changed) {
    depCache.clear();
    state.lastPanelSec = -1;
    updateTrains(nowSim());
    renderPanel(true);
  }
  renderCalib();
  return next;
}

function parseStatusTs(v) {
  if (!v) return 0;
  const t = Date.parse(String(v).trim().replace(' ', 'T') + '+08:00');
  return Number.isFinite(t) ? t : 0;
}

function statusLineInfo(id) {
  const raw = String(id || '').trim();
  const alias = STATUS_LINE_ALIASES[raw.toUpperCase()];
  const lines = (state.data && state.data.lines) || [];
  let known = alias ? lines.find((l) => l.name === alias) : null;
  if (!known) {
    const cands = lines.filter((l) => String(l.code) === raw || String(l.id) === raw);
    known = cands.find((l) => l.name === '三号线') || cands[0];
  }
  if (known) return { name: known.name, color: known.color };
  const names = { APM: 'APM', GF: '广佛线', F2: '佛山地铁2号线', F3: '佛山地铁3号线', THP1: '黄埔有轨1号线', THP2: '黄埔有轨2号线', THZ1: '海珠有轨', TNH1: '南海有轨1号线', '1': '一号线', '2': '二号线', '3': '三号线', '4': '四号线', '5': '五号线', '6': '六号线', '7': '七号线', '8': '八号线', '9': '九号线', '10': '十号线', '11': '十一号线', '12': '十二号线', '13': '十三号线', '14': '十四号线', '18': '十八号线', '21': '二十一号线', '22': '二十二号线' };
  return { name: names[raw] || alias || raw, color: '#c8102e' };
}

function normalizeStatus(raw) {
  return (Array.isArray(raw) ? raw : []).map((x) => {
    const stateNo = Number(x && x.line_state) || 0;
    return {
      lineId: String((x && x.line_id) || '').trim(),
      state: stateNo,
      stateText: STATUS_LABELS[stateNo] || '运营调整',
      start: parseStatusTs(x && x.case_start),
      end: parseStatusTs(x && x.case_end),
      hope: parseStatusTs(x && x.hope_time),
    };
  }).filter((x) => x.lineId && x.start);
}

function activeStatus(items) {
  const now = Date.now();
  return items.filter((x) =>
    x.start <= now + 5 * 60 * 1000 &&
    !(x.end && x.end < now - 5 * 60 * 1000) &&
    !(x.hope && x.hope < now - 30 * 60 * 1000));
}

function statusClock(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return fmtHM(d.getHours() * 60 + d.getMinutes());
}

function statusWhen(x) {
  const a = statusClock(x.start);
  const b = x.end ? statusClock(x.end) : (x.hope ? statusClock(x.hope) : '');
  if (a && b && !x.end) return a + ' 起，预计 ' + b + ' 恢复';
  if (a && b) return a + '–' + b;
  if (a) return a + ' 起';
  return '进行中';
}

async function requestStatus(url) {
  const direct = url === OFFICIAL_STATUS_URL;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, 8000);
  try {
    const r = await fetch(url, {
      method: direct ? 'POST' : 'GET',
      headers: direct ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: direct ? JSON.stringify({ force: 'Y', scene: 'RT' }) : undefined,
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (Array.isArray(j)) return j;
    if (j && j.ok !== false && Array.isArray(j.items)) return j.items;
    throw new Error((j && j.error) || '状态接口返回异常');
  } finally {
    clearTimeout(timer);
  }
}

async function refreshStatus() {
  const seq = (state.statusSeq || 0) + 1;
  state.statusSeq = seq;
  const urls = [];
  if (SYNC && SYNC.base) urls.push(String(SYNC.base).replace(/\/+$/, '') + '/status');
  urls.push(OFFICIAL_STATUS_URL);
  let lastError = '';
  for (const url of urls) {
    try {
      const raw = await requestStatus(url);
      if (state.statusSeq !== seq) return state.status;
      state.status = activeStatus(normalizeStatus(raw)).sort((a, b) => b.start - a.start);
      state.statusOk = true;
      state.statusError = '';
      renderStatus();
      return state.status;
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
    }
  }
  if (state.statusSeq !== seq) return state.status;
  state.statusError = lastError;
  renderStatus();
  return state.status;
}

function renderStatus() {
  const el = $('#serviceAlert');
  if (!el) return;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const lineColor = (name) => {
    const hit = (state.data && state.data.lines || []).find((l) => l.name === name);
    return hit ? hit.color : '#c8102e';
  };
  const statusRows = (state.status || []).map((x) => {
    const info = statusLineInfo(x.lineId);
    return '<div class="saRow"><span class="saLine" style="--c:' + esc(info.color) + '">' + esc(info.name) + '</span>' +
      '<span class="saText">' + esc(x.stateText) + '</span><span class="saWhen">' + esc(statusWhen(x)) + '</span></div>';
  });
  const noticeRows = [];
  for (const n of activeNotices().slice(0, 5)) {
    const key = noticeKey(n);
    const open = state.openNotices.has(key);
    const hasMore = !!(n.title || n.source);
    const detail = n.effect === 'adjust' && n.title ? '<span class="saDetail" title="' + esc(n.title) + '">' + esc(n.title) + '</span>' : '';
    noticeRows.push('<div class="saRow saNotice' + (open ? ' is-open' : '') + '"' + (hasMore ? ' data-nkey="' + esc(key) + '" tabindex="0" role="button" aria-expanded="' + (open ? 'true' : 'false') + '"' : '') + '><span class="saLine" style="--c:' + esc(lineColor(n.lineName)) + '">' + esc(n.lineName) + '</span>' +
      '<span class="saText">' + esc((n.station ? n.station + ' ' : '') + noticeLabel(n.effect)) + '</span>' + detail +
      '<span class="saWhen">' + esc(noticeWhen(n)) + '</span>' + (hasMore ? '<span class="saToggle">' + (open ? '收起' : '展开') + '</span>' : '') + '</div>');
    if (open) {
      const src = /^https?:///.test(n.source || '') ? '<a class="saSource" href="' + esc(n.source) + '" target="_blank" rel="noopener">查看官方原文</a>' : '';
      noticeRows.push('<div class="saNoticeBody">' + (n.title ? '<div class="saNoticeFull">' + esc(n.title) + '</div>' : '') + '<div class="saNoticeMeta">' + esc((n.station ? n.station + ' · ' : '') + noticeLabel(n.effect) + ' · ' + noticeWhen(n)) + src + '</div></div>');
    }
  }
  const rows = noticeRows.concat(statusRows);
  const noticeLinked = !!(SYNC && SYNC.base);
  const noticePending = noticeLinked && !state.noticesOk && !state.noticesError;
  const failed = !!(state.statusError || state.noticesError);
  const cachedNotice = activeNotices().some((n) => n.source === 'fallback' || n.source === 'cache');
  const meta = cachedNotice ? '公告缓存' : (failed ? '更新失败，稍后重试' : (noticePending ? '公告加载中' : '自动更新'));
  const head = '<div class="saHead"><span class="saTitle">官方运营状态</span><span class="saMeta">' + meta + '</span></div>';
  if (!rows.length) {
    if (!state.statusOk && !state.noticesOk && !state.noticesError) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    let normal = '当前无官方运营事件';
    if (noticePending) normal = '公告加载中…';
    else if (state.noticesError) normal = '公告更新失败，稍后重试';
    else if (state.statusError) normal = '状态更新失败，稍后重试';
    el.hidden = false;
    el.innerHTML = head + '<div class="saNormal">' + normal + '</div>';
    return;
  }
  el.hidden = false;
  el.innerHTML = head + '<div class="saRows">' + rows.join('') + '</div>';
}

function initStatus() {
  refreshStatus();
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    refreshStatus();
  }, STATUS_POLL_MS);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') refreshStatus();
    });
  }
}

/* ---------- 官方站点公告 ---------- */
function normalizeNotices(raw) {
  return (Array.isArray(raw) ? raw : []).map((x) => ({
    lineName: String((x && x.lineName) || '').trim(),
    station: String((x && x.station) || '').trim(),
    effect: ['closed', 'skip', 'suspended', 'adjust'].includes(x && x.effect) ? x.effect : '',
    start: Number(x && x.start) || 0,
    end: Number(x && x.end) || 0,
    title: String((x && x.title) || '').trim(),
    source: String((x && x.source) || '').trim(),
    confidence: Number(x && x.confidence) || 0,
  })).filter((x) => x.lineName && x.effect && x.start && x.end);
}

function activeNotices(items = state.notices) {
  const now = Date.now();
  return (items || []).filter((x) => x.start <= now + 5 * 60 * 1000 && x.end >= now - 5 * 60 * 1000);
}

function noticeAt(lineName, stationName) {
  const hit = activeNotices().filter((x) =>
    x.lineName === lineName && x.effect !== 'suspended' && x.station === stationName);
  hit.sort((a, b) => b.start - a.start);
  return hit[0] || null;
}

function stationEffect(lineName, stationName) {
  const suspended = activeNotices().find((x) => x.lineName === lineName && x.effect === 'suspended');
  if (suspended) return 'suspended';
  const n = noticeAt(lineName, stationName);
  return n ? n.effect : '';
}

function lineEffect(lineName) {
  const n = activeNotices().find((x) => x.lineName === lineName && x.effect === 'suspended');
  return n ? 'suspended' : '';
}

function noticeLabel(effect) {
  if (effect === 'closed') return '停止对外服务';
  if (effect === 'skip') return '列车不停站通过';
  if (effect === 'suspended') return '全线中断';
  if (effect === 'adjust') return '运营调整';
  return '';
}

function noticeKey(n) {
  return [n.lineName || '', n.station || '', n.effect || '', n.start || 0, n.end || 0, n.title || ''].join('|');
}

function noticeWhen(n) {
  if (!n) return '';
  const a = new Date(n.start);
  const b = new Date(n.end);
  const md = (a.getMonth() + 1) + '/' + a.getDate();
  const md2 = (b.getMonth() + 1) + '/' + b.getDate();
  const ta = fmtHM(a.getHours() * 60 + a.getMinutes());
  const tb = fmtHM(b.getHours() * 60 + b.getMinutes());
  if (md === md2) return md + ' ' + ta + '–' + tb;
  return md + '–' + md2 + ' ' + ta + '–' + tb;
}

async function requestNotices(url) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, 8000);
  try {
    const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j || j.ok === false) throw new Error((j && j.error) || '公告接口返回异常');
    return Array.isArray(j.items) ? j.items : [];
  } finally {
    clearTimeout(timer);
  }
}

async function refreshNotices() {
  if (!SYNC || !SYNC.base) return state.notices;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  const seq = (state.noticesSeq || 0) + 1;
  state.noticesSeq = seq;
  try {
    const raw = await requestNotices(String(SYNC.base).replace(/\/+$/, '') + '/notices');
    if (state.noticesSeq !== seq) return state.notices;
    state.notices = normalizeNotices(raw);
    state.noticesOk = true;
    state.noticesError = '';
    state.noticesUpdatedAt = Date.now();
  } catch (e) {
    if (state.noticesSeq !== seq) return state.notices;
    state.noticesError = e && e.name === 'AbortError' ? '公告请求超时' : (e && e.message ? e.message : String(e));
  }
  renderDataState();
  renderStatus();
  if (state.line) { renderMap(); renderPanel(true); }
  scheduleNoticeNext();
  return state.notices;
}

function scheduleNoticeNext() {
  if (typeof setTimeout === 'undefined') return;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    refreshNotices();
  }, state.noticesError ? NOTICE_RETRY_MS : NOTICE_POLL_MS);
  if (noticeTimer && typeof noticeTimer.unref === 'function') noticeTimer.unref();
}

function renderDataState() {
  const el = $('#dataState');
  if (!el) return;
  if (!SYNC || !SYNC.base) {
    el.textContent = '公告未连接';
    el.title = '没有配置共享服务，只显示线路级官方状态';
    el.dataset.state = 'off';
    return;
  }
  if (state.noticesError) {
    el.textContent = '公告重试中';
    el.title = '站级公告更新失败，30 秒后自动重试：' + state.noticesError;
    el.dataset.state = 'error';
    return;
  }
  if (!state.noticesUpdatedAt) {
    el.textContent = '公告加载中';
    el.title = '正在拉取站级公告';
    el.dataset.state = 'wait';
    return;
  }
  const min = Math.max(0, Math.floor((Date.now() - state.noticesUpdatedAt) / 60000));
  el.textContent = min < 1 ? '公告刚刚' : (min < 60 ? '公告 ' + min + ' 分钟前' : '公告 ' + Math.floor(min / 60) + ' 小时前');
  el.title = '站级公告最近一次成功更新：' + new Date(state.noticesUpdatedAt).toLocaleString('zh-CN', { hour12: false });
  el.dataset.state = min > 10 ? 'stale' : 'ok';
}

function initNotices() {
  renderDataState();
  refreshNotices();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') refreshNotices();
    });
  }
}

function calibTrainLabel(x, i) {
  const atOrigin = x.j === 0;
  const ref = atOrigin ? x.dep : x.at;
  return '第' + (i + 1) + '班 · ' + (x.d.express ? '快车 · ' : '') + fmtHM(ref) + (atOrigin ? ' 发车' : ' 到站');
}

function renderCalibTrains() {
  const line = state.line;
  const sel = $('#calibTrain');
  if (!line || !sel) return [];
  const dir = line.dirs[Number($('#calibDir') && $('#calibDir').value)];
  if (!dir) { sel.innerHTML = '<option value="0">暂无方向</option>'; sel.disabled = true; return []; }
  const expressOnly = !!($('#calibExpress') && $('#calibExpress').checked);
  const list = nextArrivalsAt(dir, state.station, simMinutes(nowSim()), 3, expressOnly ? { only: 'express' } : {});
  const prev = Number(sel.value) || 0;
  sel.innerHTML = list.length
    ? list.map((x, i) => '<option value="' + i + '">' + calibTrainLabel(x, i) + '</option>').join('')
    : '<option value="0">接下来没有可校正列车</option>';
  sel.disabled = !list.length || !!writeGate('校正');
  if (list.length) sel.value = String(Math.min(prev, list.length - 1));
  return list;
}

function renderCalib() {
  const line = state.line;
  if (!line) return;
  const sel = $('#calibDir');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = line.dirs.map((d, i) => '<option value="' + i + '">往 ' + d.to + '</option>').join('');
  if (prev !== '' && Number(prev) < line.dirs.length) sel.value = prev;

  const gate = writeGate('校正');
  const allowed = !gate;
  const dirEl = $('#calibDir'), etaEl = $('#calibEta'), applyEl = $('#calibApply'), expEl = $('#calibExpress');
  if (dirEl) dirEl.disabled = !allowed;
  if (etaEl) etaEl.disabled = !allowed;
  if (applyEl) applyEl.disabled = !allowed;
  if (expEl) expEl.disabled = !allowed;
  document.querySelectorAll('.calibQuick button').forEach((b) => { b.disabled = !allowed; });
  const hint = $('#calibLoginHint');
  if (hint) {
    hint.hidden = !gate;
    const ltxt = $('#calibLoginText');
    if (ltxt) ltxt.textContent = gate || '登录后可以校正和删班';
    const lbtn = $('#calibLoginBtn');
    if (lbtn) lbtn.hidden = backupReadOnly() || !gate || isLoggedIn();
  }
  const tv = $('#calibTurnstile');
  if (tv) {
    const showTv = !!(authRequired() && isLoggedIn() && state.turnstileSiteKey);
    tv.hidden = !showTv;
    if (showTv) mountTurnstileWidget('write');
  }

  const variants = [];
  for (const d of line.dirs) {
    for (const v of calibVariants(d)) if (!variants.includes(v)) variants.push(v);
  }
  const label = (d) => '往' + d.to + (d.express ? ' 快' : '');

  const localParts = [];
  if (state.calib && state.calib.date === todayKey(nowSim())) {
    const rec = state.calib.lines && state.calib.lines[String(line.id)];
    if (rec && rec.dirs) {
      for (const d of variants) {
        const it = rec.dirs[dirKey(d)];
        if (it) localParts.push(label(d) + ' ' + (it.shift >= 0 ? '+' : '') + Number(it.shift).toFixed(1) + ' 分');
      }
    }
  }

  const remoteParts = [];
  if (syncEnabled()) {
    const rr = (state.remote && state.remote.date === todayKeyShanghai() && state.remote.lineId === String(line.id))
      ? state.remote : null;
    if (rr && rr.dirs) {
      for (const d of variants) {
        const it = rr.dirs[dirKey(d)];
        if (it && Number(it.count) > 0) {
          remoteParts.push(label(d) + ' ' + (Number(it.shift) >= 0 ? '+' : '') + Number(it.shift).toFixed(1) + ' 分（' + it.count + ' 条）');
        }
      }
    }
  }

  const shown = remoteParts.length ? remoteParts : localParts;
  const badge = $('#calibBadge');
  if (badge) {
    badge.hidden = !shown.length;
    badge.textContent = remoteParts.length ? '共享校正' : (localParts.length ? '今日已校正' : '');
  }
  const expWrap = $('#calibExpressWrap');
  if (expWrap) {
    const st = line.stations[state.station];
    const hasExpress = !!st && variants.some((d) => d.express && d.stopSet.has(st.name));
    expWrap.hidden = !hasExpress;
    if (!hasExpress) { const box = $('#calibExpress'); if (box) box.checked = false; }
  }
  renderCalibTrains();
  const note = $('#calibNote');
  if (note) {
    if (gate) {
      note.textContent = gate;
    } else if (remoteParts.length) {
      note.textContent = remoteParts.join(' · ') + '（45 分钟内中位，自动同步）' +
        (localParts.length ? ' · 本机校正已被共享覆盖' : '');
    } else if (localParts.length) {
      note.textContent = localParts.join(' · ') + (syncEnabled() ? '（仅本机，共享服务暂无数据）' : '（仅本线今日）');
    } else if (syncEnabled() && state.remoteError) {
      note.textContent = '共享服务连接失败：' + state.remoteError + '；可先用本机校正';
    } else {
      note.textContent = '选方向和接下来 3 班中的一班，填它还有几分钟；0 = 已到站；勾“只看快车”可只列快车。';
    }
  }
  const mini = document.querySelector('.calibMini');
  if (mini) {
    if (backupReadOnly()) mini.textContent = '备用站 · 只读';
    else if (authRequired() && !isLoggedIn()) mini.textContent = '未登录';
    else if (syncEnabled()) mini.textContent = state.remoteError ? '共享连接失败 · 先用本机' : '共享 · 45 分钟';
    else mini.textContent = '仅本机 · 今日';
  }
  const reset = $('#calibReset');
  if (reset) reset.disabled = !localParts.length || !allowed;
}

async function calibrationFromUI() {
  const gate = writeGate('校正');
  if (gate) { showCalibMessage(gate); if (authRequired() && !isLoggedIn()) openAuthModal(); return; }
  const eta = $('#calibEta');
  if (!eta) return;
  const raw = String(eta.value || '').trim();
  if (!raw) { const note = $('#calibNote'); if (note) note.textContent = '先填到站预报里的分钟数'; return; }
  let r;
  try {
    const expressOnly = !!($('#calibExpress') && $('#calibExpress').checked);
    const pickIndex = Number($('#calibTrain') && $('#calibTrain').value) || 0;
    r = await applyCalibration(Number($('#calibDir').value), Number(raw), state.station, expressOnly, pickIndex);
  } catch (e) {
    const note = $('#calibNote');
    if (note) note.textContent = '校正失败：' + ((e && e.message) || e);
    return;
  }
  if (!r || !r.ok) {
    const note = $('#calibNote');
    if (note) note.textContent = (r && r.error) || '校正失败';
    return;
  }
  eta.value = '';
  const note = $('#calibNote');
  if (note) {
    const pickTxt = '第 ' + ((Number(r.pickIndex) || 0) + 1) + ' 班';
    const head = r.shared
      ? '已共享：往 ' + r.dir + (r.express ? ' 快车' : '') + ' · ' + pickTxt + ' ' + (r.shift >= 0 ? '+' : '') + r.shift.toFixed(1) + ' 分 · ' + r.count + ' 条中位'
      : '已重算：往 ' + r.dir + (r.express ? ' 快车' : '') + ' · ' + pickTxt + ' ' + (r.shift >= 0 ? '+' : '') + r.shift.toFixed(1) + ' 分 · 仅本机';
    note.textContent = r.warning ? r.warning + ' · ' + head : head;
  }
}

/* ---------- 快车 ---------- */
function parseHM(s) { const [h, m] = s.split(':').map(Number); return h * 60 + m; }

function buildExpressDir(line, baseDir, sd) {
  const travel = baseDir.order;
  const first = travel.findIndex((idx) => line.stations[idx].name === sd.stops[0]);
  const last = travel.findIndex((idx) => line.stations[idx].name === sd.stops[sd.stops.length - 1]);
  if (first < 0 || last <= first) return null;
  const order = travel.slice(first, last + 1);
  const names = order.map((idx) => line.stations[idx].name);
  const rel = names.map((n) => (sd.rel[n] != null ? sd.rel[n] : null));
  const known = rel.map((v, k) => (v != null ? k : -1)).filter((k) => k >= 0);
  if (!known.length) return null;
  const baseOff = (k) => baseDir.offsets[k] - baseDir.offsets[first];
  for (let k = 0; k < rel.length; k++) {
    if (rel[k] != null) continue;
    let prev = null, next = null;
    for (const q of known) { if (q < k) prev = q; else if (q > k && next == null) next = q; }
    if (prev != null && next != null) {
      const span = baseOff(next) - baseOff(prev) || 1;
      rel[k] = rel[prev] + (rel[next] - rel[prev]) * (baseOff(k) - baseOff(prev)) / span;
    } else if (prev != null) {
      rel[k] = rel[prev] + (baseOff(k) - baseOff(prev)) * 0.6;
    } else {
      rel[k] = rel[next] - (baseOff(next) - baseOff(k)) * 0.6;
    }
  }
  const offsets = rel.slice();
  for (let k = 1; k < offsets.length; k++) {
    if (!(offsets[k] > offsets[k - 1])) offsets[k] = offsets[k - 1] + 0.4;
  }
  const deps = {
    weekday: (sd.deps.weekday || []).map(parseHM),
    weekend: (sd.deps.weekend || sd.deps.weekday || []).map(parseHM),
  };
  if (!deps.weekday.length) return null;
  return {
    to: names[names.length - 1], order, offsets, total: offsets[offsets.length - 1],
    first: Math.min(...deps.weekday), last: Math.max(...deps.weekday),
    hw: baseDir.hw, express: true, baseTo: baseDir.to, baseDir,
    weekendOwn: !!sd.weekendOwn,
    depsExplicit: deps, stopSet: new Set(sd.stops), stopNames: sd.stops.slice(),
  };
}

function attachExpress(data, doc) {
  for (const line of data.lines) {
    const spec = doc.lines[line.name];
    if (!spec) continue;
    line.expressNote = spec.note || '';
    for (const dir of line.dirs) {
      const sd = spec.dirs[dir.to];
      if (!sd) continue;
      const ed = buildExpressDir(line, dir, sd);
      if (ed) { dir.expDirs = dir.expDirs || []; dir.expDirs.push(ed); }
    }
  }
}

/* ---------- 实际运行图（qgmzmy 2025-10-29 抓取） ---------- */
function ttUsable(dir) {
  // 2025-10-29 抓取的是工作日逐班图；周末没有逐班图，暂时也按这份图近似。
  return !!dir && !!dir.ttTrips && dir.ttTrips.length > 0;
}
function ttVariantsFor(dir) {
  if (!ttUsable(dir)) return [dir].concat(dir.expDirs || []);
  const hasWeekend = (dir.expDirs || []).some((e) => e.weekendOwn);
  if (state.day === 'weekend' && hasWeekend) {
    // 周末保留了工作日普通车，只把快车换成公开的周末快车表。
    return dir.ttTrips.filter((t) => !t.express).concat(dir.expDirs);
  }
  return dir.ttTrips.slice();
}
function weekendOnWeekday() {
  return state.day === 'weekend';
}
function dataVerText() {
  const tt = state.data && state.data.ttInfo;
  const base = (!tt || !tt.date) ? ('时刻表 ' + (state.data ? state.data.serviceDate : '--')) : ('工作日运行图 ' + tt.date + ' · 周末按工作日排');
  const live = previewNewLines() || nowSim().getTime() >= NEW_LINE_OPEN_AT;
  return base + ' · ' + (live ? (previewNewLines() ? '新线预览 12/13' : '含12/13新线') : '12/13新线 12/30 12:00 上线');
}

function lineAvailableAt(line, t) {
  const ms = t instanceof Date ? t.getTime() : Number(t);
  if (!Number.isFinite(ms)) return true;
  if (line.openAt && ms < line.openAt) return false;
  if (line.retireAt && ms >= line.retireAt) return false;
  return true;
}
function filterLinesAt(lines, t) { return (lines || []).filter((l) => lineAvailableAt(l, t)); }
function applyLineGate(force) {
  const all = state.data && state.data._allLines;
  if (!all || typeof document === 'undefined') return false;
  if (!force && !$('#lineBar')) return false;
  const lines = filterLinesAt(all, gateTime());
  const sig = lines.map((l) => l.name + '#' + l.id).join('|');
  if (!force && state._lineGateSig === sig) return false;
  state._lineGateSig = sig;
  state.data.lines = lines;
  const current = state.line;
  const keepName = current ? (current.stations[state.station] || {}).name : '';
  const same = current && (lines.find((l) => l.name === current.name) || lines.find((l) => l.code === current.code));
  depCache.clear();
  state.calib = null;
  state.drops = null;
  if ($('#lineBar')) {
    buildLineBar();
    if (same) selectLine(same, keepName);
    else selectLine(lines.find((l) => l.code === '1') || lines[0]);
  }
  return true;
}

function stationPairKm(a, b) {
  if (!a || !b || !a.c || !b.c) return 0;
  const dLat = rad(b.c[1] - a.c[1]);
  const dLon = rad(b.c[0] - a.c[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.c[1])) * Math.cos(rad(b.c[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function trimImpossibleTail(line, order, offsets, dwells) {
  // 抓取图里部分短交路车次被错误拼上了终点：最后一跳明显超速。
  // 只截掉这一站，不发明新的到站时间；截断后仍不合法的车次整班丢弃。
  while (order.length > 2) {
    const i = order.length - 1;
    const dt = offsets[i] - offsets[i - 1];
    if (!(dt > 0)) return false;
    const km = stationPairKm(line.stations[order[i - 1]], line.stations[order[i]]);
    if (km > 0 && (km / dt) * 60 > 200) {
      order.pop(); offsets.pop(); dwells.pop();
      continue;
    }
    break;
  }
  for (let i = 1; i < order.length; i++) {
    const dt = offsets[i] - offsets[i - 1];
    if (!(dt > 0)) return false;
    const km = stationPairKm(line.stations[order[i - 1]], line.stations[order[i]]);
    if (km > 0 && (km / dt) * 60 > 200) return false;
  }
  return order.length >= 2;
}

function makeTripDir(line, baseDir, t) {
  const order = (t.k || []).slice();
  const offsets = (t.o || []).map((s) => s / 60);
  const dwells = (t.w || []).map((s) => s / 60);
  if (order.length < 2 || order.length !== offsets.length || order.length !== dwells.length) return null;
  if (!Number.isFinite(t.dep)) return null;
  for (let i = 1; i < offsets.length; i++) if (!(offsets[i] > offsets[i - 1])) return null;
  if (!trimImpossibleTail(line, order, offsets, dwells)) return null;
  const lastSt = line.stations[order[order.length - 1]];
  if (!lastSt) return null;
  return {
    to: lastSt.name,
    baseTo: baseDir.to,
    express: !!t.express,
    order,
    offsets,
    dwells,
    total: offsets[offsets.length - 1],
    first: t.dep,
    last: t.dep,
    hw: baseDir.hw,
    depsExplicit: { weekday: [t.dep], weekend: [t.dep] },
    stopSet: new Set(order.map((i) => line.stations[i].name)),
    stopNames: order.map((i) => line.stations[i].name),
    tripNo: String(t.no || ''),
    tt: true,
  };
}

function attachTimetable(data, doc) {
  if (!doc || !doc.lines) return;
  const date = doc.date || '';
  let any = false;
  for (const line of data.lines) {
    // 12/13 新线是合并线路，旧逐班运行图的站序只覆盖原线段，不能套用
    if (line.openAt) continue;
    const spec = doc.lines[line.name];
    if (!spec || !spec.dirs) continue;
    let lineAny = false;
    for (const dir of line.dirs) {
      const sd = spec.dirs[dir.to];
      if (!sd || !sd.trips || !sd.trips.length) continue;
      const trips = sd.trips.map((t) => makeTripDir(line, dir, t)).filter(Boolean);
      if (!trips.length) continue;
      dir.ttTrips = trips;
      const exps = trips.filter((t) => t.express);
      if (exps.length) {
        const rep = exps[0];
        dir.ttExp = Object.assign({}, rep, {
          ttTrips: exps,
          baseTo: dir.to,
          to: rep.to,
          stopSet: new Set(rep.order.map((i) => line.stations[i].name)),
          stopNames: rep.order.map((i) => line.stations[i].name),
          depsExplicit: { weekday: exps.map((t) => t.first), weekend: exps.map((t) => t.first) },
        });
      }
      lineAny = true;
    }
    if (lineAny) { line.ttInfo = { date, source: doc.source || '' }; any = true; }
  }
  if (any) data.ttInfo = { date, source: doc.source || '' };
}

function ttDirForCalib(dir, isExpress) {
  if (!dir) return null;
  if (isExpress) return ttUsable(dir) ? dir.ttExp : ((dir.expDirs || [])[0] || null);
  return dir;
}

function calibVariants(dir) {
  const out = [dir];
  for (const e of (dir.expDirs || [])) out.push(e);
  if (ttUsable(dir) && dir.ttExp && !out.includes(dir.ttExp)) out.push(dir.ttExp);
  return out;
}

/* ---------- 几何 ---------- */
function prepGeometry(line) {
  const pts = line.route;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const kx = Math.cos(rad((a[1] + b[1]) / 2));
    cum.push(cum[i - 1] + Math.hypot((b[0] - a[0]) * kx, b[1] - a[1]));
  }
  const total = cum[cum.length - 1] || 1;
  const ptAtS = (s) => {
    const target = clamp(s, 0, 0.99999) * total;
    let lo = 0, hi = cum.length - 1;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cum[mid] <= target) lo = mid; else hi = mid; }
    const f = (target - cum[lo]) / ((cum[lo + 1] - cum[lo]) || 1);
    const a = pts[lo], b = pts[lo + 1];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  };
  return { cum, total, ptAtS };
}

/* 每个停靠站停留约 20–25 秒；快车在跳停站不停 */
function dwellFor(dir, i) {
  if (!dir || i <= 0 || i >= dir.offsets.length) return 0;
  const st = state.line ? state.line.stations[dir.order[i]] : null;
  if (st && stationEffect(state.line.name, st.name)) return 0;
  if (dir.dwells && Number.isFinite(dir.dwells[i])) return dir.dwells[i];
  const gap = dir.offsets[i] - dir.offsets[i - 1];
  if (!(gap > 0.02)) return 0;
  if (dir.express && st && !dir.stopSet.has(st.name)) return 0;
  return Math.min(0.42, gap * 0.35);
}

function originDwellFor(dir) {
  if (state.line && dir) {
    const st = state.line.stations[dir.order[0]];
    if (st && stationEffect(state.line.name, st.name)) return 0;
  }
  if (dir && dir.dwells && Number.isFinite(dir.dwells[0])) return dir.dwells[0];
  return dir ? ORIGIN_DWELL_MIN : 0;
}
function stationDwell(dir, j) {
  if (state.line && dir) {
    const st = state.line.stations[dir.order[j]];
    if (st && stationEffect(state.line.name, st.name)) return 0;
  }
  return j > 0 ? dwellFor(dir, j) : originDwellFor(dir);
}

/* 快车与慢车同站同时停靠的修正（方案 B）：慢车占着站台时，快车这一站直接通过；
   起点站另作处理——慢车在起点停 1 分钟期间快车不该也停在同一个站台，于是把该班快车
   整体顺延到慢车出站之后再发车。快车不排队等慢车，所以不会级联拖慢整条线。按天缓存。 */
const PLATFORM_MARGIN = 0.05;
const ORIGIN_STAGGER = 0.3;   // 起点让位：慢车出站后至少再隔这么久快车才发车

function dwellBase(dir, i) {
  if (!dir || i < 0 || i >= dir.offsets.length) return 0;
  if (state.line) {
    const st = state.line.stations[dir.order[i]];
    if (st && stationEffect(state.line.name, st.name)) return 0;
  }
  if (dir.dwells && Number.isFinite(dir.dwells[i])) return dir.dwells[i];
  if (i === 0) return originDwellFor(dir);
  const gap = dir.offsets[i] - dir.offsets[i - 1];
  if (!(gap > 0.02)) return 0;
  return Math.min(0.42, gap * 0.35);
}

/* 原计划停站（忽略公告）：飞站节省要按原本该停多久来算 */
function scheduledDwell(dir, i) {
  if (!dir || i <= 0 || i >= dir.offsets.length) return 0;
  const st = state.line ? state.line.stations[dir.order[i]] : null;
  if (dir.express && st && !dir.stopSet.has(st.name)) return 0;
  if (dir.dwells && Number.isFinite(dir.dwells[i])) return dir.dwells[i];
  const gap = dir.offsets[i] - dir.offsets[i - 1];
  if (!(gap > 0.02)) return 0;
  return Math.min(0.42, gap * 0.35);
}

/* 该站是否真的会停车；快车跳停和公告飞站都算不停 */
function isStopAt(dir, j) {
  if (!dir || j < 0 || j >= dir.offsets.length) return false;
  if (j === 0 || j === dir.offsets.length - 1) return true;
  const st = state.line ? state.line.stations[dir.order[j]] : null;
  if (!st) return false;
  if (dir.express && !dir.stopSet.has(st.name)) return false;
  const e = stationEffect(state.line.name, st.name);
  return e !== 'closed' && e !== 'skip';
}

function skipStation(dir, j) {
  if (!dir || j <= 0 || j >= dir.offsets.length - 1) return false;
  const st = state.line ? state.line.stations[dir.order[j]] : null;
  if (!st) return false;
  if (dir.express && !dir.stopSet.has(st.name)) return false;
  const e = stationEffect(state.line.name, st.name);
  return e === 'closed' || e === 'skip';
}

/* 用相邻区间计划时分反推峰值速度，再按 a≈1.0 m/s² 估制动/加速时间 */
const ACCEL_MPS2 = 1.0;

function segmentPeakKmh(dir, i) {
  if (!dir || i <= 0 || i >= dir.offsets.length || !state.line) return 0;
  const A = state.line.stations[dir.order[i - 1]];
  const B = state.line.stations[dir.order[i]];
  if (!A || !B) return 0;
  const dw = scheduledDwell(dir, i);
  const travel = (dir.offsets[i] - dw) - dir.offsets[i - 1];
  const dist = segDistanceKm(state.line, A, B);
  if (!(travel > 0.01) || !(dist > 0)) return 0;
  const avg = (dist / travel) * 60;
  const peak = Math.max(1.02, Math.min(1.5, 160 / avg));
  return avg * peak;
}

function brakeAccelHalf(dir, i) {
  const v = segmentPeakKmh(dir, i);
  if (!(v > 0)) return 0;
  return (v / 3.6) / ACCEL_MPS2 / 2 / 60;
}

function noticeSig(line) {
  return activeNotices()
    .filter((x) => x.lineName === line.name && x.effect !== 'suspended' && x.station)
    .map((x) => x.station + '|' + x.effect + '|' + x.start + '|' + x.end)
    .sort()
    .join(',');
}

/* 把公告飞站折算成运行时分：停站 + 进站制动 + 出站加速；
   连续飞站只算首站制动、末站加速，中间只加停站时间。 */
function effectiveOffsets(dir, base) {
  if (!dir || !base || !base.length || !state.line) return base;
  const sig = noticeSig(state.line);
  if (!sig) return base;
  const cached = dir._noticeCache;
  if (cached && cached.sig === sig && cached.base === base) return cached.eff;
  const n = base.length;
  const skip = new Array(n).fill(false);
  for (let j = 1; j < n - 1; j++) if (skipStation(dir, j)) skip[j] = true;
  if (!skip.some(Boolean)) { dir._noticeCache = { sig, base, eff: base }; return base; }
  const dwellPart = new Array(n).fill(0);
  const brakePart = new Array(n).fill(0);
  const accelPart = new Array(n).fill(0);
  let j = 1;
  while (j < n - 1) {
    if (!skip[j]) { j++; continue; }
    let k = j;
    while (k + 1 < n - 1 && skip[k + 1]) k++;
    for (let m = j; m <= k; m++) dwellPart[m] = scheduledDwell(dir, m);
    brakePart[j] = brakeAccelHalf(dir, j);
    accelPart[k] = brakeAccelHalf(dir, k + 1);
    j = k + 1;
  }
  const eff = base.slice();
  let cum = 0;
  for (let m = 0; m < n; m++) {
    if (skip[m]) eff[m] = base[m] - cum - dwellPart[m] - brakePart[m];
    else eff[m] = base[m] - cum;
    cum += dwellPart[m] + brakePart[m] + accelPart[m];
  }
  for (let m = 1; m < n; m++) if (!(eff[m] > eff[m - 1])) eff[m] = eff[m - 1] + 0.01;
  dir._noticeCache = { sig, base, eff };
  return eff;
}

function totalOf(dir, dep, isBase) {
  const offs = offsetsOf(dir, dep, isBase);
  return offs.length ? offs[offs.length - 1] : (dir ? dir.total : 0);
}

function offsKey(dir, dep, isBase) {
  return Math.round((isBase ? dep : dep - dirShift(dir)) * 1000) / 1000;
}

function ensureExp(dir) {
  const owner = dir && dir.baseDir ? dir.baseDir : dir;
  if (!owner || !owner.expDirs || !owner.expDirs.length) return;
  if (owner._ndDay === state.day) return;
  owner._ndDay = state.day;
  const wins = new Map();
  for (const dep of depsFor(owner, { base: true })) {
    for (let j = 0; j < owner.offsets.length; j++) {
      const dw = dwellBase(owner, j);
      let list = wins.get(owner.order[j]);
      if (!list) { list = []; wins.set(owner.order[j], list); }
      list.push([dep + owner.offsets[j] - dw, dep + owner.offsets[j]]);
    }
  }
  for (const ed of owner.expDirs) {
    const offsMap = new Map(), skipMap = new Map();
    for (const dep of depsFor(ed, { base: true })) {
      const offs = ed.offsets.slice();
      const skip = new Set();
      let delta = 0, originClash = false;
      for (const [aL, dL] of wins.get(ed.order[0]) || []) {
        const arr0 = dep + offs[0] - dwellBase(ed, 0), dep0 = dep + offs[0];
        if (arr0 < dL + PLATFORM_MARGIN && dep0 > aL - PLATFORM_MARGIN) {
          originClash = true;
          if (dep < dL + PLATFORM_MARGIN) delta = Math.max(delta, dL + ORIGIN_STAGGER - dep);
        }
      }
      if (originClash) {
        if (delta > 0) for (let k = 0; k < offs.length; k++) offs[k] += delta;
        skip.add(0); // 起点不再提前停靠：慢车走了快车才出现，到点直接发车
      }
      for (let j = 1; j < offs.length; j++) {
        const dw = dwellBase(ed, j);
        if (!(dw > 0)) continue;
        const st = state.line.stations[ed.order[j]];
        if (!st || !ed.stopSet.has(st.name)) continue;
        const arr = dep + offs[j] - dw, depT = dep + offs[j];
        for (const [aL, dL] of wins.get(ed.order[j]) || []) {
          if (arr < dL + PLATFORM_MARGIN && depT > aL - PLATFORM_MARGIN) { skip.add(j); break; }
        }
      }
      const key = Math.round(dep * 1000) / 1000;
      offsMap.set(key, offs);
      skipMap.set(key, skip);
    }
    ed._offs = offsMap;
    ed._noDwell = skipMap;
  }
}

/* 该班车的运行时分偏移（快车可能因起点让位整体顺延） */
function offsetsOf(dir, dep, isBase) {
  if (!dir) return [];
  let base;
  if (!dir.express) base = dir.offsets;
  else {
    ensureExp(dir);
    const map = dir._offs;
    base = (map && map.get(offsKey(dir, dep, isBase))) || dir.offsets;
  }
  return effectiveOffsets(dir, base);
}

/* 停站时长：慢车看区间间隔；快车在跳停站为 0，慢车占着站台时也不停 */
function dwellWith(dir, dep, i, isBase) {
  const base = dwellBase(dir, i);
  if (!(base > 0) || !dir.express || !state.line) return base;
  if (i > 0) {
    const st = state.line.stations[dir.order[i]];
    if (st && !dir.stopSet.has(st.name)) return 0;
  }
  ensureExp(dir);
  const set = dir._noDwell && dir._noDwell.get(offsKey(dir, dep, isBase));
  if (set && set.has(i)) return 0;
  return base;
}

function routeKmOf(line) {
  if (line._routeKm) return line._routeKm;
  const geom = prepGeometry(line);
  line._routeKm = geom.total * 111.32;
  return line._routeKm;
}

function segDistanceKm(line, A, B) {
  if (!A || !B) return 0;
  let ds = B.s - A.s;
  if (Math.abs(ds) > 0.5) ds += ds > 0 ? -1 : 1;
  return Math.abs(ds) * routeKmOf(line);
}

/* 站间速度曲线：出站加速、匀速、进站减速；对时间的积分正好走完区间。
   峰值默认 1.5 倍区间平均速度，长区间按 160 km/h 封顶，避免快线出现离谱速度。 */
function speedCurve(u, avgKmh) {
  const avg = Number.isFinite(avgKmh) && avgKmh > 0 ? avgKmh : 0;
  const peak = avg > 0 ? Math.max(1.02, Math.min(1.5, 160 / avg)) : 1.5;
  const t = 1 - 1 / peak;
  const cruise = 1 - 2 * t;
  if (u <= 0) return { f: 0, v: 0, peak };
  if (u >= 1) return { f: 1, v: 0, peak };
  if (u < t) {
    const x = u / t;
    return { f: 0.5 * peak * t * x * x, v: peak * x, peak };
  }
  if (u < t + cruise) {
    return { f: 0.5 * peak * t + peak * (u - t), v: peak, peak };
  }
  const w = (1 - u) / t;
  return { f: 1 - 0.5 * peak * t * w * w, v: peak * w, peak };
}

function trainPos(line, dir, minutes, dep) {
  if (minutes < 0) {
    const A = line.stations[dir.order[0]];
    const B = line.stations[dir.order[1]] || A;
    return { s: A.s, i: 0, f: 0, u: 0, A, B, dwelling: true, dwellLeft: -minutes, pre: true, speedKmh: 0, distKm: 0, runEnd: 0 };
  }
  const off = offsetsOf(dir, dep);
  const p = clamp(minutes, off[0] || 0, off[off.length - 1] || dir.total);
  let i = 0;
  while (i < off.length - 2 && p >= off[i + 1]) i++;
  // 从最近一个真正停车的站开始算这一程；连续飞站合并，到下一站才减速
  let runStart = i;
  while (runStart > 0 && !isStopAt(dir, runStart)) runStart--;
  let runEnd = i + 1;
  while (runEnd < off.length - 1 && !isStopAt(dir, runEnd)) runEnd++;
  const dwell = dwellWith(dir, dep, runEnd);
  const arrive = off[runEnd] - dwell;
  const moveSpan = Math.max(0.01, arrive - off[runStart]);
  const u = clamp((p - off[runStart]) / moveSpan, 0, 1);
  const dwelling = p >= arrive;
  const segs = [];
  let totalDist = 0;
  for (let k = runStart; k < runEnd; k++) {
    const a = line.stations[dir.order[k]];
    const b = line.stations[dir.order[k + 1]];
    const d = segDistanceKm(line, a, b);
    segs.push(d);
    totalDist += d;
  }
  const avgKmh = totalDist > 0 ? (totalDist / moveSpan) * 60 : 0;
  const curve = speedCurve(dwelling ? 1 : u, avgKmh);
  const target = totalDist * curve.f;
  let seg = runStart;
  let lf = curve.f;
  let walked = 0;
  for (let k = 0; k < segs.length; k++) {
    const d = segs[k];
    if (k === segs.length - 1 || target <= walked + d) {
      seg = runStart + k;
      lf = d > 0 ? clamp((target - walked) / d, 0, 1) : curve.f;
      break;
    }
    walked += d;
  }
  const A = line.stations[dir.order[seg]], B = line.stations[dir.order[seg + 1]];
  let ds = B.s - A.s;
  if (Math.abs(ds) > 0.5) ds += ds > 0 ? -1 : 1;
  let speedKmh = 0;
  if (!dwelling && avgKmh > 0) speedKmh = avgKmh * curve.v;
  let s = (A.s + ds * lf + 1) % 1;
  return { s, i: seg, f: lf, u, A, B, dwelling, dwellLeft: Math.max(0, off[runEnd] - p), pre: false, speedKmh, distKm: totalDist, runEnd };
}

/* 当前区间 A→B 的屏幕方向（SVG 的 y 向下，atan2 后直接用于 rotate） */
function trainAngle(line, proj, pos) {
  const A = pos.A, B = pos.B;
  if (!A || !B || !A.c || !B.c) return 0;
  const a = proj(A.c[0], A.c[1]), b = proj(B.c[0], B.c[1]);
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
  return Number.isFinite(ang) ? ang : 0;
}

/* ---------- 投影 ---------- */
function makeProjection(line) {
  const W = 1000, H = 680, PAD = line.stations.length >= 24 ? 130 : 96;
  let latSum = 0;
  for (const p of line.route) latSum += p[1];
  const lat0 = latSum / line.route.length;
  const kx = Math.cos(rad(lat0));
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of line.route) {
    const x = p[0] * kx, y = p[1];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const dx = Math.max(1e-9, maxX - minX), dy = Math.max(1e-9, maxY - minY);
  const k = Math.min((W - 2 * PAD) / dx, (H - 2 * PAD) / dy);
  const ox = (W - dx * k) / 2 - minX * k;
  const oy = (H - dy * k) / 2 + maxY * k;
  return (lng, lat) => [lng * kx * k + ox, oy - lat * k];
}

function stationXY(line, proj, st) {
  if (st.c) return proj(st.c[0], st.c[1]);
  return null;
}

const svgEl = (tag, attrs) => {
  const el = document.createElementNS(NS, tag);
  if (attrs) for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
};

/* ---------- 线路列表 ---------- */
function lineSort(a, b) {
  const ga = a.group === 'tram' ? 1 : 0, gb = b.group === 'tram' ? 1 : 0;
  if (ga !== gb) return ga - gb;
  const na = parseInt(a.code, 10), nb = parseInt(b.code, 10);
  const va = Number.isFinite(na) ? na : 900, vb = Number.isFinite(nb) ? nb : 900;
  if (va !== vb) return va - vb;
  return a.name.localeCompare(b.name, 'zh');
}
function isLightHex(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length !== 6) return false;
  const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] > 0.5;
}
function lineRailCode(line) {
  if (line.name === '三北线') return '3北';
  if (line.name.includes('知识城')) return '14支';
  if (line.name.includes('二沙岛')) return '12东';
  if (line.code === 'THZ1') return '海珠';
  if (line.code === 'THP1') return '黄埔1';
  if (line.code === 'THP2') return '黄埔2';
  if (line.code === 'TNH1') return '南海1';
  if (line.code === 'F2') return '佛2';
  if (line.code === 'F3') return '佛3';
  return line.code;
}
function lineBadgeMain(line) {
  if (line.code === 'GF') return '广佛线';
  if (line.code === 'APM') return 'APM';
  if (line.code === 'F2') return '佛山2号线';
  if (line.code === 'F3') return '佛山3号线';
  if (line.group === 'tram') return line.name.replace(/(\d+)号线$/, '$1');
  return line.code + '号线';
}
function lineBadgeSub(line) {
  if (line.code === 'GF') return 'Guangfo Line';
  if (line.code === 'APM') return 'APM';
  if (line.code === 'F2') return 'Foshan Line 2';
  if (line.code === 'F3') return 'Foshan Line 3';
  if (line.code === 'THZ1') return 'Haizhu Tram Line 1';
  if (line.code === 'THP1') return 'Huangpu Tram Line 1';
  if (line.code === 'THP2') return 'Huangpu Tram Line 2';
  if (line.code === 'TNH1') return 'Nanhai Tram Line 1';
  return 'Line ' + line.code;
}
function lineBadgeHTML(line) {
  return '<div class="lineBadge' + (isLightHex(line.color) ? ' on-light' : '') + '" style="--c:' + line.color + '">' +
    '<b>' + lineBadgeMain(line) + '</b><span>' + lineBadgeSub(line) + '</span></div>';
}
let railRaf = 0;
const RAIL_COPIES = 5;
const RAIL_POINTER_OFFSET = -10;
let railProgrammaticUntil = 0;
let railSelectingFromScroll = false;
let railRemoteTimer = 0;
let railSnapTimer = 0;
let railWheelLockUntil = 0;

function railNow() { return globalThis.performance ? performance.now() : Date.now(); }
function railLines() {
  return Array.from(document.querySelectorAll('#lineBar .railLine'));
}
function railCenterY(br) {
  return br.top + br.height / 2 + RAIL_POINTER_OFFSET;
}
function updateRailPadding() {
  const bar = $('#lineBar');
  const items = railLines();
  if (!bar || !items.length) return;
  const h = bar.clientHeight || 0;
  if (!h) return;
  const first = items[0];
  const ih = first.offsetHeight || 33;
  const target = h / 2 + RAIL_POINTER_OFFSET;
  const padTop = Math.max(0, target - ih / 2);
  const padBottom = Math.max(0, h - target - ih / 2);
  bar.style.paddingTop = padTop + 'px';
  bar.style.paddingBottom = padBottom + 'px';
  const br = bar.getBoundingClientRect();
  const wrap = bar.closest ? bar.closest('.railWrap') : null;
  const ptr = wrap ? wrap.querySelector('.railPointer') : null;
  if (wrap && ptr && br && br.height) {
    const wr = wrap.getBoundingClientRect();
    if (wr) ptr.style.top = (br.top + target - wr.top) + 'px';
  }
}
function updateRailVisuals() {
  const bar = $('#lineBar');
  const br = bar && bar.getBoundingClientRect ? bar.getBoundingClientRect() : null;
  if (!bar || !br || !br.height) return;
  const center = railCenterY(br);
  const half = Math.max(1, br.height / 2);
  for (const item of railLines()) {
    const r = item.getBoundingClientRect();
    if (!r || !r.height) continue;
    const d = Math.abs((r.top + r.bottom) / 2 - center);
    const t = Math.min(1, d / half);
    item.style.opacity = String(1 - t * 0.48);
    item.style.transform = 'scale(' + (1 - t * 0.10).toFixed(3) + ')';
  }
}
function nearestRailLine() {
  const bar = $('#lineBar');
  if (!bar) return null;
  const items = railLines();
  if (!items.length) return null;
  const br = bar.getBoundingClientRect();
  if (!br || !br.height) return null;
  const center = railCenterY(br);
  let best = null, bestD = Infinity;
  for (const item of items) {
    const r = item.getBoundingClientRect();
    if (!r || !r.height) continue;
    const d = Math.abs((r.top + r.bottom) / 2 - center);
    if (d < bestD) { bestD = d; best = item; }
  }
  return best;
}
function railScrollToItem(item, smooth) {
  const bar = $('#lineBar');
  if (!bar || !item || typeof bar.scrollTo !== 'function') return;
  const br = bar.getBoundingClientRect ? bar.getBoundingClientRect() : null;
  const cr = item.getBoundingClientRect ? item.getBoundingClientRect() : null;
  if (!br || !cr || !br.height || !cr.height) return;
  const h = bar.clientHeight || br.height;
  const contentCenter = cr.top + cr.height / 2 - br.top + bar.scrollTop;
  const targetTop = contentCenter - (h / 2 + RAIL_POINTER_OFFSET);
  const maxTop = Math.max(0, bar.scrollHeight - bar.clientHeight);
  const top = Math.max(0, Math.min(maxTop, targetTop));
  if (Math.abs(top - bar.scrollTop) < 0.5) return;
  railProgrammaticUntil = railNow() + (smooth ? 520 : 90);
  try { bar.scrollTo({ top, behavior: smooth ? 'auto' : 'auto' }); }
  catch (_) { bar.scrollTop = top; }
}
function railCycleHeight() {
  const items = railLines();
  const n = state.data && state.data.lines ? state.data.lines.length : 0;
  if (!n || items.length < n * 2) return 0;
  const h = items[n].offsetTop - items[0].offsetTop;
  return h > 0 ? h : 0;
}
function railNormalizeScroll() {
  const bar = $('#lineBar');
  if (!bar) return;
  const cycle = railCycleHeight();
  if (!cycle) return;
  const maxTop = Math.max(0, bar.scrollHeight - bar.clientHeight);
  let top = bar.scrollTop;
  let changed = false;
  if (top < cycle * 0.75) { top += cycle; changed = true; }
  else if (top > maxTop - cycle * 0.75) { top -= cycle; changed = true; }
  if (changed) bar.scrollTop = Math.max(0, Math.min(maxTop, top));
}
function railClosestItem(key) {
  const bar = $('#lineBar');
  if (!bar || !key) return null;
  const br = bar.getBoundingClientRect();
  if (!br || !br.height) return null;
  const center = railCenterY(br);
  let best = null, bestD = Infinity;
  for (const el of railLines()) {
    if (el.dataset.key !== key) continue;
    const r = el.getBoundingClientRect();
    if (!r || !r.height) continue;
    const d = Math.abs((r.top + r.bottom) / 2 - center);
    if (d < bestD) { bestD = d; best = el; }
  }
  return best;
}
function revealRailLine(name) {
  const item = railClosestItem(name);
  if (item) railScrollToItem(item, false);
}
function railRecenterCurrent() {
  updateRailPadding();
  const key = state.line && state.line.name;
  if (key) {
    const item = railClosestItem(key);
    if (item) railScrollToItem(item, false);
  }
  updateRailVisuals();
}
function scheduleRailSnap(delay) {
  clearTimeout(railSnapTimer);
  railSnapTimer = setTimeout(() => {
    if (railProgrammaticUntil && railNow() < railProgrammaticUntil) return;
    const key = state.line && state.line.name;
    const item = railClosestItem(key);
    if (!item) return;
    railScrollToItem(item, false);
    updateRailVisuals();
  }, delay == null ? 140 : delay);
}
function bindRailScroll() {
  const bar = $('#lineBar');
  if (!bar || bar.dataset.railBound === '1') return;
  bar.dataset.railBound = '1';
  const markUser = () => { railProgrammaticUntil = 0; };
  bar.addEventListener('pointerdown', markUser, { passive: true });
  bar.addEventListener('touchstart', markUser, { passive: true });
  bar.addEventListener('wheel', (e) => {
    e.preventDefault();
    markUser();
    const dy = e.deltaY || e.deltaX || 0;
    if (!dy) return;
    const now = railNow();
    if (railWheelLockUntil && now < railWheelLockUntil) {
      railWheelLockUntil = now + 160;
      return;
    }
    const lines = [...state.data.lines].sort(lineSort);
    if (!lines.length) return;
    let idx = lines.findIndex((l) => state.line && l.name === state.line.name);
    if (idx < 0) idx = 0;
    const step = dy > 0 ? 1 : -1;
    const next = lines[(idx + step + lines.length) % lines.length];
    railWheelLockUntil = now + 160;
    selectLine(next, state.line ? state.line.stations[state.station]?.name : null);
  }, { passive: false });
  bar.addEventListener('scroll', () => {
    updateRailVisuals();
    if (railProgrammaticUntil && railNow() < railProgrammaticUntil) return;
    railNormalizeScroll();
    if (railRaf) return;
    const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
    railRaf = raf(() => {
      railRaf = 0;
      if (railProgrammaticUntil && railNow() < railProgrammaticUntil) return;
      railNormalizeScroll();
      const item = nearestRailLine();
      if (!item || !item.dataset.key) return;
      const line = state.data.lines.find((l) => l.name === item.dataset.key);
      if (!line || (state.line && state.line.name === line.name)) return;
      railSelectingFromScroll = true;
      try { selectLine(line, state.line ? state.line.stations[state.station]?.name : null); }
      finally { railSelectingFromScroll = false; }
      scheduleRailSnap(120);
    });
    scheduleRailSnap(160);
  }, { passive: true });
  const recenterLater = () => {
    const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
    raf(() => railRecenterCurrent());
    setTimeout(() => railRecenterCurrent(), 120);
  };
  window.addEventListener('resize', recenterLater);
  if (document.addEventListener) {
    document.addEventListener('fullscreenchange', recenterLater);
    document.addEventListener('webkitfullscreenchange', recenterLater);
  }
  if (typeof ResizeObserver !== 'undefined') {
    let lastH = 0;
    const ro = new ResizeObserver(() => {
      const h = bar.clientHeight || 0;
      if (!h || (lastH && Math.abs(h - lastH) < 1)) return;
      lastH = h;
      recenterLater();
    });
    const track = bar.closest ? (bar.closest('.railWrap') || bar) : bar;
    try { ro.observe(track, { box: 'border-box' }); }
    catch (_) { ro.observe(track); }
  }
}

function buildLineBar() {
  const bar = $('#lineBar');
  bar.innerHTML = '';
  const lines = [...state.data.lines].sort(lineSort);
  const sel = $('#lineSelect');
  if (sel) {
    sel.innerHTML = '';
    for (const line of lines) {
      const o = document.createElement('option');
      o.value = line.name;
      o.textContent = line.name;
      sel.appendChild(o);
    }
  }
  for (let copy = 0; copy < RAIL_COPIES; copy++) {
    for (const line of lines) {
      const b = document.createElement('button');
      b.className = 'railLine';
      b.style.setProperty('--c', line.color);
      b.dataset.key = line.name;
      b.dataset.copy = String(copy);
      b.title = line.name;
      b.innerHTML = '<span class="railSwatch' + (isLightHex(line.color) ? ' on-light' : '') + '">' + lineRailCode(line) + '</span>' +
        '<span class="railName">' + line.name + '</span>';
      b.addEventListener('click', () => {
        const keep = state.line ? state.line.stations[state.station]?.name : null;
        selectLine(line, keep);
      });
      bar.appendChild(b);
    }
  }
  bindRailScroll();
  updateRailPadding();
  const mid = Math.floor(RAIL_COPIES / 2);
  const curKey = state.line ? state.line.name : (lines[0] && lines[0].name);
  const midItem = railLines().find((el) => el.dataset.key === curKey && Number(el.dataset.copy) === mid);
  if (midItem) railScrollToItem(midItem, false);
  updateRailVisuals();
  const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
  const centerNow = () => {
    updateRailPadding();
    const n = lines.length;
    const key = state.line ? state.line.name : (lines[0] && lines[0].name);
    const it = railLines().find((el) => el.dataset.key === key && Number(el.dataset.copy) === mid) || midItem;
    if (it) railScrollToItem(it, false);
    railNormalizeScroll();
    updateRailVisuals();
  };
  raf(centerNow);
  setTimeout(centerNow, 120);
}

function pickStation(line, preferName) {
  if (preferName) {
    const i = line.stations.findIndex((s) => s.name === preferName);
    if (i >= 0) return i;
  }
  const mid = Math.floor(line.stations.length / 2);
  let best = mid, bestD = Infinity;
  line.stations.forEach((s, i) => {
    if (!s.hc || !s.hc.length) return;
    const d = Math.abs(i - mid);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

function selectLine(line, preferName) {
  state.line = line;
  state.station = pickStation(line, preferName);
  state.view = { z: 1, x: 0, y: 0 };
  state.tip = null;
  $('#trainTip').hidden = true;
  document.querySelectorAll('.railLine').forEach((c) => {
    const active = c.dataset.key === line.name;
    c.classList.toggle('active', active);
    if (active) c.setAttribute('aria-current', 'true'); else c.removeAttribute('aria-current');
  });
  if (!railSelectingFromScroll) revealRailLine(line.name);
  updateRailVisuals();
  const lineSel = $('#lineSelect');
  if (lineSel) lineSel.value = line.name;
  const sel = $('#stSelect');
  sel.innerHTML = line.stations.map((s, i) => '<option value="' + i + '">' + s.name + (s.hc && s.hc.length ? ' · 换乘' : '') + '</option>').join('');
  sel.value = String(state.station);
  renderMap();
  renderPanel(true);
  const eta = $('#calibEta'); if (eta) eta.value = '';
  const cdir = $('#calibDir'); if (cdir) cdir.value = '';
  const cexp = $('#calibExpress'); if (cexp) cexp.checked = false;
  state.remote = null;
  state.remoteError = '';
  renderCalib();
  if (syncEnabled()) {
    if (railSelectingFromScroll) {
      clearTimeout(railRemoteTimer);
      railRemoteTimer = setTimeout(() => { if (syncEnabled()) refreshRemote(); }, 260);
    } else refreshRemote();
  }
  const hash = '#line=' + encodeURIComponent(line.name) + '&st=' + encodeURIComponent(line.stations[state.station].name);
  history.replaceState(null, '', hash);
}

/* ---------- 地图 ---------- */
function rootScaleNow() {
  try { const m = state.svg && state.svg.getScreenCTM ? state.svg.getScreenCTM() : null; if (m && m.a) return Math.abs(m.a) || 1; } catch {}
  return 1;
}

function renderMap() {
  const line = state.line;
  const svg = $('#map');
  svg.innerHTML = '';

  state.labelLayer = null;
  state.proj = null;
  state.geom = null;
  const world = svgEl('g', { id: 'world' });
  svg.appendChild(world);
  state.world = world;
  state.svg = svg;
  applyView();

  const proj = makeProjection(line);
  state.proj = proj;
  state.geom = prepGeometry(line);

  const d = line.route.map((p, i) => {
    const [x, y] = proj(p[0], p[1]);
    return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
  }).join(' ');
  world.appendChild(svgEl('path', { d, class: 'mapCasing' }));
  world.appendChild(svgEl('path', { d, class: 'mapLine', style: 'stroke:' + line.color }));

  const pts = line.stations.map((st) => stationXY(line, proj, st)).filter(Boolean);
  const dots = svgEl('g', { id: 'dots' });
  const order = line.stations.map((s, i) => i).sort((a, b) => {
    const pa = (a === state.station ? 3 : 0) + (line.stations[a].hc.length ? 2 : 0);
    const pb = (b === state.station ? 3 : 0) + (line.stations[b].hc.length ? 2 : 0);
    return pb - pa || a - b;
  });

  // 站点
  line.stations.forEach((st, i) => {
    const xy = stationXY(line, proj, st);
    if (!xy) return;
    const [x, y] = xy;
    const transfer = st.hc && st.hc.length > 0;
    const selected = i === state.station;
    const mk = 1 / rootScaleNow();
    const g = svgEl('g', { class: 'stationNode', 'data-i': i, transform: 'translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ') scale(' + mk.toFixed(5) + ')' });
    const R = { selected: 4.8, notice: 4.2, transfer: 2.9, normal: 2.1, core: 0.85, hit: 10 };
    if (selected) {
      g.appendChild(svgEl('circle', { cx: 0, cy: 0, r: R.selected, class: 'mapSelRing' }));
    }
    const fx = stationEffect(line.name, st.name);
    if (fx && fx !== 'suspended') {
      g.appendChild(svgEl('circle', { cx: 0, cy: 0, r: R.notice, class: 'mapNoticeRing ' + fx }));
      const fxText = svgEl('text', { x: 0, y: -11, 'text-anchor': 'middle', class: 'mapNoticeText ' + fx });
      fxText.textContent = fx === 'closed' ? '关' : '飞';
      g.appendChild(fxText);
    }
    g.appendChild(svgEl('circle', {
      cx: 0, cy: 0, r: transfer ? R.transfer : R.normal,
      class: transfer ? 'mapTransfer' : 'mapStation',
      style: transfer ? 'stroke:' + line.color : '',
    }));
    if (transfer) g.appendChild(svgEl('circle', { cx: 0, cy: 0, r: R.core, class: 'mapTransferCore' }));
    g.appendChild(svgEl('circle', { cx: 0, cy: 0, r: R.hit, fill: 'transparent', style: 'cursor:pointer' }));
    const title = svgEl('title'); title.textContent = st.name; g.appendChild(title);
    g.addEventListener('click', (e) => { e.stopPropagation(); selectStation(i); });
    dots.appendChild(g);
  });

  // 站名：屏幕空间固定字号，缩放时重新布局并避让
  world.appendChild(dots);
  const trains = svgEl('g', { id: 'trains' });
  world.appendChild(trains);
  state.trainLayer = trains;
  state.labelLayer = svgEl('g', { id: 'labels' });
  world.appendChild(state.labelLayer);
  state._labelZ = (state.view && state.view.z) || 1;
  renderLabelsInto(state.labelLayer);
  updateTrains(nowSim());
}

function renderLabelsInto(layer) {
  const line = state.line, proj = state.proj, geom = state.geom;
  if (!layer || !line || !proj || !geom) return;
  layer.innerHTML = '';
  const z = (state.view && state.view.z) ? state.view.z : 1;
  const rs = rootScaleNow();
  const unit = 1 / (z * rs); // world units per CSS pixel
  const boxes = [];
  const hit = (r) => boxes.some((b) => !(r.x + r.w < b.x || r.x > b.x + b.w || r.y + r.h < b.y || r.y > b.y + b.h));
  // 站点标记按屏幕像素固定绘制；缩放后标记会放大，障碍使用其世界坐标半径
  for (let i = 0; i < line.stations.length; i++) {
    const st = line.stations[i];
    const xy = stationXY(line, proj, st);
    if (!xy) continue;
    const transfer = st.hc && st.hc.length > 0;
    const rr = (i === state.station ? 5.8 : (transfer ? 3.8 : 3.0)) / rs;
    boxes.push({ x: xy[0] - rr, y: xy[1] - rr, w: rr * 2, h: rr * 2 });
  }
  const order = line.stations.map((s, i) => i).sort((a, b) => {
    const pa = (a === state.station ? 3 : 0) + (line.stations[a].hc.length ? 2 : 0);
    const pb = (b === state.station ? 3 : 0) + (line.stations[b].hc.length ? 2 : 0);
    return pb - pa || a - b;
  });
  for (const i of order) {
    const st = line.stations[i];
    const xy = stationXY(line, proj, st);
    if (!xy) continue;
    const [x, y] = xy;
    const selected = i === state.station;
    const transfer = st.hc && st.hc.length > 0;
    const name = st.name;
    const fs = selected ? 11.2 : (transfer ? 10.4 : 9.6);
    const wS = name.length * fs + 7, hS = 14.5;
    const w = wS * unit, h = hS * unit;
    const p1 = geom.ptAtS(clamp(st.s - 0.003, 0, 0.9999));
    const p2 = geom.ptAtS(clamp(st.s + 0.003, 0, 0.9999));
    const q1 = proj(p1[0], p1[1]), q2 = proj(p2[0], p2[1]);
    let nx = -(q2[1] - q1[1]), ny = q2[0] - q1[0];
    const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
    if (ny > 0) { nx = -nx; ny = -ny; }
    const obs = selected ? 5.8 : (transfer ? 3.8 : 3.0);
    const obsR = obs * z;
    const hw = wS / 2, hh = hS / 2;
    const offN = obsR + (Math.abs(nx) >= Math.abs(ny) ? hw : hh) + 2.5;
    const sideX = obsR + hw + 2.5, sideY = obsR + hh + 2.5;
    const cands = [
      [nx * offN, ny * offN], [-nx * offN, -ny * offN],
      [sideX, 0], [-sideX, 0], [0, -sideY], [0, sideY],
    ];
    let rect = null;
    for (const [dxS, dyS] of cands) {
      const cx = x + dxS * unit, cy = y + dyS * unit;
      const r = { x: cx - w / 2, y: cy - h / 2, w, h };
      if (selected || !hit(r)) { rect = r; break; }
    }
    if (!rect) continue;
    boxes.push(rect);
    const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
    const g = svgEl('g', { transform: 'translate(' + cx.toFixed(2) + ' ' + cy.toFixed(2) + ') scale(' + unit.toFixed(5) + ')' });
    if (selected) {
      g.appendChild(svgEl('rect', {
        x: -wS / 2 - 3, y: -hS / 2 - 1, width: wS + 6, height: hS + 2, rx: 2, class: 'mapSelBox',
      }));
    }
    const t = svgEl('text', {
      x: 0, y: 0.5, 'text-anchor': 'middle', 'dominant-baseline': 'middle',
      class: 'mapLabel' + (transfer ? ' transfer' : '') + (selected ? ' selected' : ''),
      style: 'font-size:' + fs + 'px',
      'font-weight': selected ? 700 : (transfer ? 600 : 400),
    });
    t.textContent = name;
    g.appendChild(t);
    layer.appendChild(g);
  }
}
function resetView() {
  state.view = { z: 1, x: 0, y: 0 };
  applyView();
}
function applyView() {
  if (!state.world) return;
  const v = state.view;
  state.world.setAttribute('transform', 'translate(' + v.x.toFixed(2) + ' ' + v.y.toFixed(2) + ') scale(' + v.z.toFixed(3) + ')');
  if (state.labelLayer && state.proj && state.geom && (state._labelZ == null || Math.abs(state._labelZ - v.z) > 0.001)) {
    state._labelZ = v.z;
    renderLabelsInto(state.labelLayer);
  }
}

function svgPoint(evt) {
  const svg = state.svg;
  const p = svg.createSVGPoint();
  p.x = evt.clientX; p.y = evt.clientY;
  return p.matrixTransform(svg.getScreenCTM().inverse());
}

/* ---------- 列车 ---------- */
function activeTrains(line, dir, nowMin) {
  const out = [];
  if (lineEffect(line.name)) return out;
  const deps = depsFor(dir);
  const offsBase = deps.length ? offsetsOf(dir, deps[0]) : (dir.offsets || []);
  let cutoff = -Infinity;
  const rec = dirCalib(dir);
  if (rec && Number.isFinite(rec.anchor) && rec.stationIdx != null) {
    const j = dir.order.indexOf(Number(rec.stationIdx));
    if (j >= 0) {
      const dw = stationDwell(dir, j);
      cutoff = rec.anchor - ((offsBase[j] || 0) - dw);
    }
  }
  for (const dep of deps) {
    if (dep < cutoff - 0.05) continue;
    if (isDroppedTrip(dir, dep, dir.tripNo)) continue;
    const t = nowMin - dep;
    const pre = dwellWith(dir, dep, 0);
    const offs = offsetsOf(dir, dep);
    const total = offs.length ? offs[offs.length - 1] : dir.total;
    if (t >= -pre + (offs[0] || 0) && t <= total) out.push({ dep, t, pre: t < 0 });
  }
  return out;
}

function updateTrains(now) {
  const line = state.line;
  if (!line || !state.trainLayer) return;
  const nowMin = simMinutes(now);
  const layer = state.trainLayer;
  layer.innerHTML = '';
  state.trains = [];
  if (lineEffect(line.name) === 'suspended') {
    const hud = $('#hud');
    if (hud) hud.innerHTML = lineBadgeHTML(line) + '<div class="hSub">' + line.stations.length + ' 站 · 官方公告：全线中断</div>';
    const ft = $('#footTrains');
    if (ft) ft.textContent = '0 列（官方公告全线中断）';
    return;
  }
  const variants = [];
  for (const dir of line.dirs) {
    for (const d of ttVariantsFor(dir)) variants.push(d);
  }
  for (const dir of variants) {
    for (const { dep, t } of activeTrains(line, dir, nowMin)) {
      const pos = trainPos(line, dir, t, dep);
      const p = state.geom.ptAtS(pos.s);
      const [x, y] = state.proj(p[0], p[1]);
      const g = svgEl('g', { class: 'trainDot' + (dir.express ? ' express' : '') + (pos.dwelling ? ' dwelling' : ''), style: 'cursor:pointer' });
      const z = (state.view && state.view.z) ? state.view.z : 1;
      const inv = 1 / z;
      const iconScale = inv / rootScaleNow();
      const dot = svgEl('g', { transform: 'translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ') scale(' + iconScale.toFixed(5) + ')' });
      const angle = trainAngle(line, state.proj, pos);
      if (dir.express) {
        dot.appendChild(svgEl('rect', { x: -6.5, y: -6.5, width: 13, height: 13, rx: 2.2, class: 'trainOuter' }));
        dot.appendChild(svgEl('rect', { x: -5.2, y: -5.2, width: 10.4, height: 10.4, rx: 1.7, class: 'trainExpressMark' }));
        const tx = svgEl('text', { x: 0, y: 0.3, 'text-anchor': 'middle', 'dominant-baseline': 'middle', style: 'font-size:7.1px', class: 'trainExpressText' });
        tx.textContent = '快';
        dot.appendChild(tx);
      } else {
        dot.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 4.6, class: 'trainOuter' }));
        dot.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 3.1, class: 'trainCore', style: 'stroke:' + line.color }));
        dot.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 0.95, class: 'trainCenter', style: 'fill:' + line.color }));
      }
      const arrow = svgEl('g', { transform: 'rotate(' + angle.toFixed(1) + ')' });
      arrow.appendChild(svgEl('path', {
        d: 'M5.2 -1.9 L8.8 0 L5.2 1.9 Z',
        class: 'trainArrow',
        fill: dir.express ? 'var(--express)' : line.color,
      }));
      dot.appendChild(arrow);
      g.appendChild(dot);
      let nextName = dir.to;
      const nextStart = pos.dwelling ? (pos.runEnd || pos.i + 1) + 1 : pos.i + 1;
      for (let k = nextStart; k < dir.order.length; k++) {
        if (isStopAt(dir, k)) { nextName = line.stations[dir.order[k]].name; break; }
      }
      const offsT = offsetsOf(dir, dep);
      const runEnd = Number.isFinite(pos.runEnd) ? pos.runEnd : pos.i + 1;
      const atTerminal = !pos.pre && runEnd >= offsT.length - 1;
      const dwellSec = pos.pre ? Math.max(0, Math.round(-t * 60)) : Math.max(0, Math.round((offsT[runEnd] - t) * 60));
      const dwellTxt = pos.pre ? '起点站停站中 · 约 ' + dwellSec + ' 秒后发车' : (atTerminal ? '终到站停站中' : '停站中 · 约 ' + dwellSec + ' 秒后发车');
      const speedTxt = (!pos.pre && !pos.dwelling && Number.isFinite(pos.speedKmh)) ? ' · 区间约 ' + Math.round(pos.speedKmh) + ' km/h' : '';
      const depShow = dep + (offsT[0] || 0);
      const title = svgEl('title');
      title.textContent = (dir.express ? '快车 · ' : '') + '往 ' + dir.to + ' · ' + fmtHM(depShow) + ' 发车' + (pos.dwelling ? ' · ' + dwellTxt : speedTxt);
      g.appendChild(title);
      g.addEventListener('click', (e) => {
        e.stopPropagation();
        $('#trainTip').hidden = false;
        $('#trainTip').innerHTML = '<b>' + (dir.express ? '快车 · ' : '') + '往 ' + dir.to + '</b>' + fmtHM(depShow) + ' 发车 · ' + (pos.pre ? '起点站待发' : '已运行 ' + Math.floor(t) + ' 分' + speedTxt) + '<br>' + (pos.dwelling ? dwellTxt : '下一站 ' + nextName);
      });
      layer.appendChild(g);
      state.trains.push({ dir, dep, t, express: !!dir.express, angle, x, y, dwelling: pos.dwelling, dwellSec, pre: !!pos.pre, speedKmh: pos.speedKmh });
    }
  }
  const hud = $('#hud');
  const d0 = line.dirs[0];
  const expN = state.trains.filter((x) => x.express).length;
  const maxKmh = LINE_MAX_KMH[line.name];
  const d0Total = totalOf(d0, d0.first || 0);
  hud.innerHTML = lineBadgeHTML(line) +
    '<div class="hSub">' + line.stations.length + ' 站 · 全程 ' + Math.round(d0Total) + ' 分 · ' + state.trains.length + ' 列车运行中' +
    (expN ? '（快车 ' + expN + '）' : '') + (maxKmh ? ' · 最高 ' + maxKmh + ' km/h' : '') + '</div>';
  $('#footTrains').textContent = state.trains.length + ' 列（推演' + (expN ? '，快车 ' + expN : '') + '）';
}

/* ---------- 右侧面板 ---------- */
function selectStation(i) {
  state.station = i;
  $('#stSelect').value = String(i);
  renderMap();
  renderPanel(true);
  renderCalib();
  const hash = '#line=' + encodeURIComponent(state.line.name) + '&st=' + encodeURIComponent(state.line.stations[i].name);
  history.replaceState(null, '', hash);
}

function stopsAhead(line, dir, stationIdx, pos) {
  const j = dir.order.indexOf(stationIdx);
  if (j < 0) return 0;
  if (line.name === '十一号线') {
    const n = dir.order.length;
    let c = 0, k = pos.i, guard = 0;
    while (guard++ < n) {
      k = (k + 1) % n;
      if (!isStopAt(dir, k)) continue;
      c++;
      if (k === j) break;
    }
    return c;
  }
  let c = 0;
  for (let k = pos.i + 1; k <= j && k < dir.order.length; k++) {
    if (isStopAt(dir, k)) c++;
  }
  return c;
}

function nextStopLabel(line, dir, pos) {
  if (!pos) return '';
  const start = pos.dwelling ? (pos.runEnd || pos.i + 1) + 1 : pos.i + 1;
  for (let k = start; k < dir.order.length; k++) {
    if (isStopAt(dir, k)) return line.stations[dir.order[k]].name;
  }
  return '终点站';
}

function renderPanel(force) {
  const line = state.line;
  const st = line.stations[state.station];
  if (!st) return;
  $('#stName').textContent = st.name;
  const badges = [];
  badges.push('<span class="lineChip' + (isLightHex(line.color) ? ' on-light' : '') + '" style="background:' + line.color + '">' + line.name + '</span>');
  for (const h of (st.hc || [])) {
    const c = colorByName.get(h) || 'var(--dim2)';
    badges.push('<span class="badge"><i style="background:' + c + '"></i>' + h + '</span>');
  }
  $('#stBadges').innerHTML = badges.join('');
  const tt = state.data.ttInfo;
  const hasTT = (line.dirs || []).some((d) => ttUsable(d));
  if (state.day === 'weekend') {
    $('#footData').textContent = hasTT && tt && tt.date
      ? '周末按工作日图 ' + tt.date
      : '周末按工作日时刻';
  } else {
    $('#footData').textContent = hasTT && tt && tt.date
      ? '工作日图 ' + tt.date
      : '时刻表 ' + state.data.serviceDate;
  }

  const now = nowSim();
  const nowMin = simMinutes(now);
  const el = $('#forecastPanel');
  if (!el) return;

  const lineNotice = lineEffect(line.name);
  const stationNotice = stationEffect(line.name, st.name);
  if (lineNotice || stationNotice) {
    const fx = lineNotice || stationNotice;
    const n = activeNotices().find((x) => x.lineName === line.name &&
      (fx === 'suspended' ? x.effect === 'suspended' : x.station === st.name && x.effect === fx));
    el.innerHTML = '<div class="fcWrap"><section class="fcPanel fcNoticePanel">' +
      '<div class="fcHead"><div class="fcTitle"><i></i>官方公告</div><div class="fcMeta">' +
      (fx === 'suspended' ? '全线' : st.name) + '</div></div>' +
      '<div class="fcNoticeBody"><div class="fcNoticeMain">' + (fx === 'suspended' ? line.name + ' ' : '') + noticeLabel(fx) + '</div>' +
      (n ? '<div class="fcNoticeWhen">' + noticeWhen(n) + (n.title ? ' · ' + n.title : '') + '</div>' : '') +
      '<div class="fcNoticeHint">按官方公告，' + (fx === 'suspended' ? '全线本次不显示列车位置和到站预报。' : '本站本次不显示到站预报。') + '</div></div></section></div>';
    return;
  }

  const light = isLightHex(line.color);
  const ink = light ? '#1d2228' : '#fff';
  const logoSet = line.name === '广佛线'
    ? { light: 'guangfo-logo.png', dark: 'guangfo-logo-dark.png', alt: '广佛地铁' }
    : line.name.startsWith('佛山地铁')
      ? { light: 'foshan-logo.png', dark: 'foshan-logo-dark.png', alt: '佛山地铁' }
      : line.name === '海珠有轨'
        ? { light: 'tram-gz-logo.png', dark: 'tram-gz-logo-dark.png', alt: '广州有轨电车' }
        : line.name.startsWith('黄埔有轨')
          ? { light: 'huangpu-tram-logo.png', dark: 'huangpu-tram-logo-dark.png', alt: '黄埔有轨电车' }
          : line.name.startsWith('南海有轨')
            ? { light: 'nanhai-tram-logo.png', dark: 'nanhai-tram-logo-dark.png', alt: '南海铁投' }
            : { light: 'logo.png', dark: 'logo-dark.png', alt: '广州地铁' };
  const logoSrc = light ? logoSet.light : logoSet.dark;
  const dateText = fmtDateCN(now);
  const clockText = fmtClock(now).slice(0, 5);
  const w = state.weather || {};
  const tempText = w.temp != null ? '温度 ' + Number(w.temp).toFixed(1) + '℃' : '温度 --℃';
  const humText = w.humidity != null ? '湿度 ' + Math.round(Number(w.humidity)) + '%' : '湿度 --';
  const windText = w.wind || '风 --';
  const stationEn = (s) => (s && s.en) || '';
  const stationObj = (name) => line.stations.find((s) => s.name === name);

  const header = () => '<div class="pidTop" style="background:' + line.color + ';color:' + ink + '">' +
    '<div class="pidStation"><b>' + st.name + '</b><em>' + stationEn(st) + '</em></div>' +
    '<div class="pidDateTime"><span>' + dateText + '</span><b>' + clockText + '</b></div>' +
    '<div class="pidWeather"><b>' + tempText + '</b><span>' + humText + '</span><span>' + windText + '</span></div>' +
    (logoSrc ? '<img class="pidLogo" src="' + logoSrc + '" alt="' + logoSet.alt + '">' : '<span class="pidLogo pidLogoText">南海有轨</span>') +
  '</div>';
  const dirHead = (dir) => '<div class="pidDirHead" style="--c:' + line.color + '"><span>往 ' + dir.to + '</span></div>';

  const renderDir = (dir) => {
    const list = nextArrivalsAt(dir, state.station, nowMin, 3);
    if (!list.length) {
      return '<section class="pidPanel">' + dirHead(dir) + '<div class="pidEmpty">' + (state.trains.length
        ? '本方向末班已过<br>线上还有 ' + state.trains.length + ' 列车在跑完区间'
        : '本方向暂无后续列车') + '</div></section>';
    }
    if (list[0].at - nowMin > 60) {
      return '<section class="pidPanel">' + dirHead(dir) + '<div class="pidEmpty">现在非运营时间<br>今日首班约 ' + fmtHM(list[0].at) + '</div></section>';
    }
    const rows = list.map((x, k) => {
      const atOrigin = x.j === 0;
      const ref = atOrigin ? x.dep : x.at;
      const diff = Math.max(0, ref - nowMin);
      const here = nowMin >= x.at - 0.05 && nowMin <= x.leave + 0.05;
      const labelCn = ['本趟', '下一趟', '第三趟'][k];
      const labelEn = ['This train', 'Next train', 'Third train'][k];
      let val, valEn;
      if (atOrigin) {
        if (diff < 1) { val = '即将始发'; valEn = 'Departing'; }
        else { const m = Math.floor(diff); val = m + '分钟'; valEn = m + ' Min'; }
      } else if (here) {
        val = k === 0 ? '列车到站' : '已到站';
        valEn = 'Arriving';
      } else if (diff < 0.7) {
        val = '即将到站'; valEn = 'Arriving';
      } else {
        const m = Math.floor(diff);
        val = m + '分钟'; valEn = m + ' Min';
      }
      let nextCn = '请勿上车';
      const ord = x.d.order;
      for (let k = x.j + 1; k < ord.length; k++) {
        if (isStopAt(x.d, k)) { nextCn = line.stations[ord[k]].name; break; }
      }
      const nextEn = nextCn === '请勿上车' ? 'Not get on train' : stationEn(stationObj(nextCn));
      const toObj = stationObj(x.d.to);
      const toEn = stationEn(toObj);
      const tripNo = (x.d && x.d.tripNo) ? String(x.d.tripNo) : '';
      const dropGate = writeGate('删班');
      const drop = '<button class="fcDrop pidDrop" type="button" data-dir="' + line.dirs.indexOf(dir) + '" data-express="' + (x.d.express ? '1' : '0') + '" data-trip="' + encodeURIComponent(tripNo) + '" data-dep="' + Number(x.dep).toFixed(3) + '" title="' + (dropGate || '这班不对，删掉') + '"' + (dropGate ? ' disabled' : '') + '>删</button>';
      const exp = x.d.express ? '<span class="pidExp">快车</span>' : '';
      return '<div class="pidRow' + (k === 0 ? ' first' : '') + '">' +
        '<div class="pidItem"><div class="pidLine"><span class="pidK">' + labelCn + '：</span><span class="pidV">' + val + '</span></div><div class="pidEn">' + labelEn + ' : <span class="pidEv">' + valEn + '</span></div></div>' +
        '<div class="pidItem"><div class="pidLine"><span class="pidK">下一站：</span><span class="pidV">' + nextCn + '</span></div><div class="pidEn">Next station : <span class="pidEv">' + nextEn + '</span></div></div>' +
        '<div class="pidItem"><div class="pidLine"><span class="pidK">开往：</span><span class="pidV">' + x.d.to + '</span>' + exp + '</div><div class="pidEn">Towards : <span class="pidEv">' + toEn + '</span></div></div>' +
        drop +
      '</div>';
    }).join('');
    return '<section class="pidPanel">' + dirHead(dir) + rows + '</section>';
  };
  el.innerHTML = '<div class="fcWrap pidBoard">' + header() + line.dirs.map(renderDir).join('') + '</div>';
}

/* ---------- 主循环 ---------- */
let rafAt = 0;
function tick(force) {
  if (!state.line) return;
  const now = nowSim();
  applyLineGate(false);
  if (state.remote && state.remote.date !== todayKeyShanghai()) { state.remote = null; depCache.clear(); }
  if (state.calib && state.calib.date !== todayKey(nowSim())) { state.calib = null; depCache.clear(); renderCalib(); }
  const day = dayTypeOf(now);
  if (day !== state.day) {
    state.day = day;
    depCache.clear();
    const dv = $('#dataVer');
    if (dv) dv.textContent = dataVerText();
  }
  const simMode = state.timeOverride ? (now.getTime() < Date.now() ? '回放' : '预测') : '';
  const approx = weekendOnWeekday();
  $('#dayType').textContent = (approx ? '周末图 · 按工作日排' : '工作日图') + ' · ' +
    ['周日','周一','周二','周三','周四','周五','周六'][now.getDay()] + (simMode ? ' · ' + simMode : '');
  $('#clock').textContent = fmtClock(now) + (state.speed !== 1 ? ' ×' + fmtSpeed(state.speed) : '');
  $('#clock').title = simMode ? simMode + '中：' + fmtClock(now) + '。点“时刻”可回到现在。' : '';
  updateTrains(now);
  const sec = Math.floor(now.getTime() / 1000);
  if (force || sec !== state.lastPanelSec) {
    state.lastPanelSec = sec;
    renderPanel(force);
  }
  const dm = Math.floor(Date.now() / 60000);
  if (state.dataMin !== dm) { state.dataMin = dm; renderDataState(); }
}

/* ---------- 缩放 / 拖动 ---------- */
function bindView() {
  const svg = $('#map');
  let drag = null;
  const pointers = new Map();
  let pinch = null;

  svg.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.trainDot') || e.target.closest('.stationNode')) return;
    pointers.set(e.pointerId, svgPoint(e));
    svg.setPointerCapture(e.pointerId);
    if (pointers.size === 1) drag = { p: svgPoint(e), x: state.view.x, y: state.view.y };
    if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: state.view.z }; drag = null; }
  });
  svg.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = svgPoint(e);
    pointers.set(e.pointerId, p);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, pinch.z * d / (pinch.d || 1));
      return;
    }
    if (drag) {
      state.view.x = drag.x + p.x - drag.p.x;
      state.view.y = drag.y + p.y - drag.p.y;
      applyView();
    }
  });
  const up = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) drag = null;
  };
  svg.addEventListener('pointerup', up);
  svg.addEventListener('pointercancel', up);

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = svgPoint(e);
    zoomAt(p.x, p.y, state.view.z * Math.exp(-e.deltaY * 0.0012));
  }, { passive: false });

  svg.addEventListener('dblclick', resetView);
}
function zoomAt(px, py, z) {
  z = clamp(z, 0.85, 3.5);
  const v = state.view;
  const ratio = z / v.z;
  v.x = px - (px - v.x) * ratio;
  v.y = py - (py - v.y) * ratio;
  v.z = z;
  applyView();
}


/* ---------- 弹窗 ---------- */
let netReset = () => {};
function syncModalLock() {
  const any = [...document.querySelectorAll('.modal')].some((m) => !m.hidden);
  document.body.classList.toggle('locked', any);
}
function showModal(sel) {
  const m = $(sel);
  if (!m) return;
  m.hidden = false;
  syncModalLock();
}
function hideModal(sel) {
  const m = $(sel);
  if (!m) return;
  m.hidden = true;
  syncModalLock();
}
function hideAllModals() {
  if (state.confirmResolver) resolveConfirm(false);
  ['#about', '#speedModal', '#timeModal', '#netModal', '#authModal', '#logModal', '#confirmModal'].forEach((id) => {
    const m = $(id);
    if (m) m.hidden = true;
  });
  syncModalLock();
}
function fsElement() {
  if (typeof document === 'undefined') return null;
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
function updateFsButton() {
  const b = $('#fsBtn');
  if (!b) return;
  const on = !!fsElement();
  b.textContent = on ? '⤡' : '⤢';
  b.title = on ? '退出全屏' : '全屏（隐藏浏览器栏）';
  b.setAttribute('aria-label', on ? '退出全屏' : '全屏');
}
async function toggleFullscreen() {
  if (typeof document === 'undefined') return;
  try {
    if (!fsElement()) {
      const el = document.documentElement;
      const fn = el && (el.requestFullscreen || el.webkitRequestFullscreen);
      if (!fn) {
        if (typeof alert === 'function') alert('这个浏览器不支持网页全屏，可以把它添加到主屏幕再打开。');
        return;
      }
      try { await fn.call(el, { navigationUI: 'hide' }); }
      catch (e) { await fn.call(el); }
    } else {
      const fn = document.exitFullscreen || document.webkitExitFullscreen;
      if (fn) await fn.call(document);
      if (typeof screen !== 'undefined' && screen.orientation && screen.orientation.unlock) {
        try { screen.orientation.unlock(); } catch (e) {}
      }
    }
  } catch (e) {}
  updateFsButton();
}
function openSpeedModal() {
  const inp = $('#speedInput');
  if (inp) inp.value = fmtSpeed(state.speed);
  showModal('#speedModal');
}
function openTimeModal() {
  const inp = $('#timeInput');
  if (inp) inp.value = currentTimeInput();
  const hint = $('#timeHint');
  if (hint) {
    hint.textContent = state.timeOverride
      ? '当前是' + (nowSim().getTime() < Date.now() ? '回放' : '预测') + '：' + currentTimeInput() + '。'
      : '当前是真实时间。';
  }
  showModal('#timeModal');
}
function openNetModal() {
  showModal('#netModal');
  netReset();
}
function bindNetView() {
  const vp = $('#netViewport'), img = $('#netImg');
  if (!vp || !img) return;
  const view = { z: 1, x: 0, y: 0 };
  let base = 0;
  const measure = () => {
    const r = vp.getBoundingClientRect();
    base = Math.max(1, Math.min(r.width, r.height));
  };
  const apply = () => {
    if (!base) measure();
    const size = base * view.z;
    img.style.width = size + 'px';
    img.style.height = size + 'px';
    img.style.transform = 'translate(-50%,-50%) translate(' + view.x + 'px,' + view.y + 'px)';
  };
  const pointers = new Map();
  let drag = null, pinch = null;
  const reset = () => {
    measure();
    view.z = 1; view.x = 0; view.y = 0;
    apply();
    netReset = reset;
  };
  netReset = reset;
  const zoom = (px, py, z) => {
    z = clamp(z, 0.8, 8);
    const r = vp.getBoundingClientRect();
    const cx = px - r.left - r.width / 2;
    const cy = py - r.top - r.height / 2;
    const qx = (cx - view.x) / view.z;
    const qy = (cy - view.y) / view.z;
    view.z = z;
    view.x = cx - qx * z;
    view.y = cy - qy * z;
    apply();
  };
  const zoomCenter = (z) => {
    const r = vp.getBoundingClientRect();
    zoom(r.left + r.width / 2, r.top + r.height / 2, view.z * z);
  };
  vp.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    vp.setPointerCapture(e.pointerId);
    if (pointers.size === 1) drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: view.z };
      drag = null;
    }
  });
  vp.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      zoom(mx, my, pinch.z * d / (pinch.d || 1));
      return;
    }
    if (drag) {
      view.x = drag.vx + e.clientX - drag.x;
      view.y = drag.vy + e.clientY - drag.y;
      apply();
    }
  });
  const up = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) drag = null;
  };
  vp.addEventListener('pointerup', up);
  vp.addEventListener('pointercancel', up);
  vp.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom(e.clientX, e.clientY, view.z * Math.exp(-e.deltaY * 0.0012));
  }, { passive: false });
  vp.addEventListener('dblclick', reset);
  if (window.addEventListener) window.addEventListener('resize', () => { measure(); apply(); });
  const zin = $('#netZoomIn'), zout = $('#netZoomOut'), nreset = $('#netReset'), nclose = $('#netClose');
  if (zin) zin.addEventListener('click', () => zoomCenter(1.3));
  if (zout) zout.addEventListener('click', () => zoomCenter(1 / 1.3));
  if (nreset) nreset.addEventListener('click', reset);
  if (nclose) nclose.addEventListener('click', () => hideModal('#netModal'));
}

/* ---------- 事件 ---------- */
function bindUI() {
  $('#speedBtn').addEventListener('click', openSpeedModal);
  const fsBtn = $('#fsBtn');
  if (fsBtn) fsBtn.addEventListener('click', toggleFullscreen);
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => {
    document.addEventListener(ev, updateFsButton);
  });
  updateFsButton();
  const themeBtn = $('#themeBtn');
  if (themeBtn) themeBtn.addEventListener('click', cycleTheme);
  $('#aboutBtn').addEventListener('click', () => showModal('#about'));
  $('#closeAbout').addEventListener('click', () => hideModal('#about'));
  $('#about').addEventListener('click', (e) => { if (e.target.id === 'about') hideModal('#about'); });
  const serviceAlert = $('#serviceAlert');
  if (serviceAlert) {
    const toggleNotice = (target) => {
      const row = target && target.closest ? target.closest('[data-nkey]') : null;
      if (!row) return;
      const key = row.getAttribute('data-nkey');
      if (!key) return;
      if (state.openNotices.has(key)) state.openNotices.delete(key); else state.openNotices.add(key);
      renderStatus();
    };
    serviceAlert.addEventListener('click', (e) => toggleNotice(e.target));
    serviceAlert.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNotice(e.target); }
    });
  }
  const mapReset = $('#mapReset');
  if (mapReset) mapReset.addEventListener('click', resetView);
  const authBtn = $('#authBtn');
  if (authBtn) authBtn.addEventListener('click', openAuthModal);
  const authClose = $('#authClose');
  if (authClose) authClose.addEventListener('click', () => hideModal('#authModal'));
  const authModal = $('#authModal');
  if (authModal) authModal.addEventListener('click', (e) => { if (e.target.id === 'authModal') hideModal('#authModal'); });
  const authQq = $('#authQq');
  if (authQq) authQq.addEventListener('click', () => authOpenProvider('qq'));
  const authGoogle = $('#authGoogle');
  if (authGoogle) authGoogle.addEventListener('click', () => authOpenProvider('google'));
  const authGithub = $('#authGithub');
  if (authGithub) authGithub.addEventListener('click', () => authOpenProvider('github'));
  const authX = $('#authX');
  if (authX) authX.addEventListener('click', () => authOpenProvider('x'));
  const authSend = $('#authSendCode');
  if (authSend) authSend.addEventListener('click', authSendEmailCode);
  const authVerify = $('#authVerify');
  if (authVerify) authVerify.addEventListener('click', authVerifyEmailCode);
  const authLogin = $('#authLogin');
  if (authLogin) authLogin.addEventListener('click', authLoginLocal);
  const authRegister = $('#authRegister');
  if (authRegister) authRegister.addEventListener('click', authRegisterLocal);
  const authMailAdmin = $('#authMailAdmin');
  if (authMailAdmin) authMailAdmin.addEventListener('click', () => {
    const link = adminMailtoLink(state.user);
    if (!link) { setAuthNote('未配置管理员邮箱，请联系站长'); return; }
    location.href = link;
  });
  const authShowRegister = $('#authShowRegister');
  if (authShowRegister) authShowRegister.addEventListener('click', () => { const b = $('#authRegisterBox'); if (b) b.hidden = !b.hidden; });
  const authLogoutBtn = $('#authLogout');
  if (authLogoutBtn) authLogoutBtn.addEventListener('click', authLogout);
  const calibLoginBtn = $('#calibLoginBtn');
  if (calibLoginBtn) calibLoginBtn.addEventListener('click', openAuthModal);
  const authEmail = $('#authEmail');
  if (authEmail) authEmail.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); authSendEmailCode(); } });
  const authCode = $('#authCode');
  if (authCode) authCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); authVerifyEmailCode(); } });
  const logBtn = $('#logBtn');
  if (logBtn) logBtn.addEventListener('click', openLogModal);
  const mobileLogBtn = $('#mobileLogBtn');
  if (mobileLogBtn) mobileLogBtn.addEventListener('click', openLogModal);
  const logClose = $('#logClose');
  if (logClose) logClose.addEventListener('click', closeLogModal);
  const logModalEl = $('#logModal');
  if (logModalEl) logModalEl.addEventListener('click', (e) => { if (e.target.id === 'logModal') closeLogModal(); });
  const logLine = $('#logLine');
  if (logLine) logLine.addEventListener('change', () => loadLogs(true));
  const logAction = $('#logAction');
  if (logAction) logAction.addEventListener('change', () => loadLogs(true));
  const logMore = $('#logMore');
  if (logMore) logMore.addEventListener('click', () => loadLogs(false));
  const logList = $('#logList');
  if (logList) logList.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('[data-event]') : null;
    if (!b || b.disabled) return;
    restoreLogEvent(Number(b.dataset.event));
  });
  const profileSave = $('#profileSave');
  if (profileSave) profileSave.addEventListener('click', saveProfile);
  const profileAvatarReset = $('#profileAvatarReset');
  if (profileAvatarReset) profileAvatarReset.addEventListener('click', resetProfileAvatar);
  const profileAvatarFile = $('#profileAvatarFile');
  if (profileAvatarFile) profileAvatarFile.addEventListener('change', onProfileAvatarFileChange);
  const confirmCancel = $('#confirmCancel');
  if (confirmCancel) confirmCancel.addEventListener('click', () => resolveConfirm(false));
  const confirmOk = $('#confirmOk');
  if (confirmOk) confirmOk.addEventListener('click', () => resolveConfirm(true));
  const confirmModalEl = $('#confirmModal');
  if (confirmModalEl) confirmModalEl.addEventListener('click', (e) => { if (e.target.id === 'confirmModal') resolveConfirm(false); });
  $('#stSelect').addEventListener('change', (e) => selectStation(Number(e.target.value)));
  $('#prevSt').addEventListener('click', () => selectStation((state.station - 1 + state.line.stations.length) % state.line.stations.length));
  $('#nextSt').addEventListener('click', () => selectStation((state.station + 1) % state.line.stations.length));
  $('#map').addEventListener('click', () => { $('#trainTip').hidden = true; });
  const calibApply = $('#calibApply');
  if (calibApply) calibApply.addEventListener('click', calibrationFromUI);
  const calibEta = $('#calibEta');
  if (calibEta) calibEta.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); calibrationFromUI(); } });
  const calibReset = $('#calibReset');
  if (calibReset) calibReset.addEventListener('click', clearCalibration);
  const forecast = $('#forecastPanel');
  if (forecast) forecast.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.fcDrop') : null;
    if (!btn || !state.line || btn.disabled) return;
    const dir = state.line.dirs[Number(btn.dataset.dir)];
    if (!dir) return;
    const gate = writeGate('删班');
    if (gate) { showCalibMessage(gate); if (authRequired() && !isLoggedIn()) openAuthModal(); return; }
    const tripNo = decodeURIComponent(btn.dataset.trip || '');
    const dep = Number(btn.dataset.dep);
    const exp = btn.dataset.express === '1';
    (async () => {
      const ok = await askConfirm('删除这班？', '往 ' + dir.to + (exp ? ' · 快车' : '') + ' · ' + fmtHM(dep) + ' 发车。删除后会写入公开日志，任何登录用户都可以在日志里恢复。', '删除这班');
      if (!ok) return;
      try {
        const res = await Promise.resolve(dropTrip(dir, { d: { tripNo }, dep, express: exp }));
        if (res && !res.ok) { showCalibMessage(res.error || '删班失败'); if (res.needAuth) openAuthModal(); }
        else if (res && res.warning) showCalibMessage(res.warning);
      } catch (err) {
        showCalibMessage('删班失败：' + ((err && err.message) || err));
      }
    })();
  });
  const calibDir = $('#calibDir');
  if (calibDir) calibDir.addEventListener('change', renderCalibTrains);
  const calibExp = $('#calibExpress');
  if (calibExp) calibExp.addEventListener('change', renderCalibTrains);
  document.querySelectorAll('.calibQuick [data-eta]').forEach((b) => {
    b.addEventListener('click', () => {
      const eta = $('#calibEta');
      if (eta) { eta.value = b.dataset.eta; eta.focus(); }
    });
  });

  document.querySelectorAll('[data-tool]').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.tool === 'net') openNetModal();
      else if (b.dataset.tool === 'time') openTimeModal();
      else if (b.dataset.tool === 'fs') toggleFullscreen();
    });
  });
  const lineSel = $('#lineSelect');
  if (lineSel) lineSel.addEventListener('change', (e) => {
    const line = state.data.lines.find((l) => l.name === e.target.value);
    if (line) selectLine(line);
  });

  const speedApply = $('#speedApply');
  if (speedApply) speedApply.addEventListener('click', () => {
    const inp = $('#speedInput');
    const v = parseFloat(inp ? inp.value : '');
    if (setSpeed(v)) hideModal('#speedModal');
    else if (inp) inp.value = fmtSpeed(state.speed);
  });
  document.querySelectorAll('[data-speed]').forEach((b) => {
    b.addEventListener('click', () => {
      if (setSpeed(Number(b.dataset.speed))) hideModal('#speedModal');
    });
  });
  const speedInput = $('#speedInput');
  if (speedInput) speedInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (speedApply) speedApply.click(); }
  });
  const speedClose = $('#speedClose');
  if (speedClose) speedClose.addEventListener('click', () => hideModal('#speedModal'));

  const timeApply = $('#timeApply');
  if (timeApply) timeApply.addEventListener('click', () => {
    const inp = $('#timeInput');
    if (jumpToTime(inp ? inp.value : '')) hideModal('#timeModal');
    else {
      const hint = $('#timeHint');
      if (hint) hint.textContent = '时间格式应为 HH:MM，例如 08:30。';
    }
  });
  document.querySelectorAll('[data-time]').forEach((b) => {
    b.addEventListener('click', () => {
      if (jumpToTime(b.dataset.time)) hideModal('#timeModal');
    });
  });
  const timeInput = $('#timeInput');
  if (timeInput) timeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (timeApply) timeApply.click(); }
  });
  const timeNow = $('#timeNow');
  if (timeNow) timeNow.addEventListener('click', () => { resetToNow(); hideModal('#timeModal'); });
  const timeClose = $('#timeClose');
  if (timeClose) timeClose.addEventListener('click', () => hideModal('#timeModal'));

  ['#speedModal', '#timeModal', '#netModal'].forEach((id) => {
    const m = $(id);
    if (m) m.addEventListener('click', (e) => { if (e.target === m) hideModal(id); });
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideAllModals(); });
  bindNetView();
}

function hydrateVariantDirs(data) {
  for (const l of (data.lines || [])) {
    for (const d of (l.dirs || [])) {
      for (const ed of (d.expDirs || [])) {
        if (!ed.stopSet) {
          const names = ed.stopNames || (ed.order || []).map(i => (l.stations[i] || {}).name).filter(Boolean);
          ed.stopNames = names;
          ed.stopSet = new Set(names);
        }
        if (ed.baseTo == null) ed.baseTo = d.to;
        if (!ed.baseDir) ed.baseDir = d;
        if (ed.express == null) ed.express = false;
      }
    }
  }
}

/* ---------- 启动 ---------- */
async function main() {
  const [res, expRes, ttRes] = await Promise.all([
    fetch('data.json', { cache: 'no-store' }),
    fetch('express.json', { cache: 'no-store' }),
    fetch('timetable.json', { cache: 'no-store' }).catch(() => null),
  ]);
  state.data = await res.json();
  state.data._allLines = state.data.lines.slice();
  state.data.lines = filterLinesAt(state.data._allLines, gateTime());
  state._lineGateSig = state.data.lines.map((l) => l.name + '#' + l.id).join('|');
  if (expRes.ok) attachExpress(state.data, await expRes.json());
  if (ttRes && ttRes.ok) {
    try { attachTimetable(state.data, await ttRes.json()); } catch (e) { console.warn('timetable.json 读取失败', e); }
  }
  hydrateVariantDirs(state.data);
  for (const l of state.data.lines) colorByName.set(l.name, l.color);
  state.calib = readCalib();
  state.drops = readDrops();
  $('#dataVer').textContent = dataVerText();
  buildLineBar();
  bindUI();
  bindView();
  const hash = new URLSearchParams(location.hash.slice(1));
  const wantLine = hash.get('line');
  const wantSt = hash.get('st');
  const line = state.data.lines.find((l) => l.name === wantLine) ||
    state.data.lines.find((l) => l.code === '1') || state.data.lines[0];
  selectLine(line, wantSt);
  state.day = dayTypeOf(nowSim());
  globalThis.__gz = { state, selectLine, selectStation, renderMap, renderPanel, nowSim, tick, trainPos, dwellFor, depsFor, activeTrains, stationDwell, originDwellFor, dirShift, dirAnchor, remoteFor, refreshRemote, refreshStatus, renderStatus, normalizeStatus, activeStatus, statusLineInfo, statusWhen, normalizeNotices, activeNotices, noticeAt, stationEffect, lineEffect, noticeLabel, noticeWhen, refreshNotices, renderDataState, renderCalibTrains, calibrationInput, nextArrivalsAt, collectArrivals, applyCalibration, clearCalibration, renderCalib, todayKeyShanghai, dwellWith, ensureExp, offsetsOf, dwellBase, lineBadgeHTML, applyTheme, cycleTheme, jumpToTime, resetToNow, currentTimeInput, setSpeed, showModal, hideModal, hideAllModals, openSpeedModal, openTimeModal, openNetModal, attachTimetable, ttUsable, dropTrip, isDroppedTrip, localDrops, remoteDrops, refreshWeather, initAuth, refreshAuthUI, renderAuthModal, openAuthModal, authSendEmailCode, authVerifyEmailCode, authLoginLocal, authRegisterLocal, authLogout, resetTurnstile, writeGate, authRequired, backupReadOnly, isLoggedIn, authOnMain, mountTurnstileWidget, currentTurnstileToken, openLogModal, closeLogModal, loadLogs, renderLogList, restoreLogEvent, saveProfile, askConfirm, resolveConfirm, onProfileAvatarFileChange, resetProfileAvatar, applyLineGate, filterLinesAt, lineAvailableAt, hydrateVariantDirs };
  initAuth();
  tick(true);
  initStatus();
  initNotices();
  refreshWeather();
  setInterval(refreshWeather, 10 * 60 * 1000);
  setInterval(() => tick(false), 250);
  if (syncEnabled()) {
    const pollMs = Number(SYNC.pollMs) || 30000;
    setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      refreshRemote();
    }, pollMs);
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'hidden') refreshRemote();
      });
    }
  }
  // 手机上把地址栏 hash 同步为可分享状态
}

initTheme();
main().catch((e) => {
  document.body.innerHTML = '<pre style="color:#f88;padding:20px;white-space:pre-wrap">加载失败：' + (e && e.message) + '</pre>';
});
