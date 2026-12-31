/* 广州地铁共享校正 API + 官方公告解析 + 登录认证：Cloudflare Pages 高级模式 _worker.js
   同域路径：/api/health、/api/reports、/api/status、/api/notices、/api/notices/import、/api/notices/refresh、/api/auth/*；其余请求交给静态资源。 */
const W = 45 * 60 * 1000;
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = 3;

const BACKUP_ORIGIN_FALLBACK = 'https://xiaochess0914.github.io';
const cors = (env) => {
  const raw = String((env && env.ALLOW_ORIGIN) || '').split(',').map((s) => s.trim()).filter((o) => o && o !== '*');
  const allow = raw[0] || BACKUP_ORIGIN_FALLBACK;
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Admin-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  };
};
const json = (data, status, env, extra) => new Response(JSON.stringify(data), {
  status: status || 200,
  headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors(env), extra || {}),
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
function startOfTodayShanghai() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 8 * 3600 * 1000;
}
const hash = async (s) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).slice(0, 12).map((x) => x.toString(16).padStart(2, '0')).join('');
};

const MAIN_ORIGIN_FALLBACK = 'https://gzmetro-live-0914.pages.dev';
function allowedOrigins(env) {
  const raw = String((env && env.ALLOW_ORIGIN) || '').split(',').map((s) => s.trim()).filter(Boolean);
  const set = new Set([MAIN_ORIGIN_FALLBACK]);
  for (const o of raw) if (o && o !== '*') set.add(o);
  return set;
}
function badOrigin(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigins(env).has(origin)) return true;
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return true;
  return false;
}
function originError(request, env) {
  if (!badOrigin(request, env)) return null;
  return json({ ok: false, code: 'BAD_ORIGIN', error: '请求来源不允许' }, 403, env);
}
function maskEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at <= 0) return '';
  const local = e.slice(0, at), dom = e.slice(at + 1);
  const keep = local.length <= 2 ? 1 : 2;
  return local.slice(0, keep) + '***@' + dom;
}
function cleanLabel(v, max) {
  return String(v || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max || 40);
}
function safeDisplayName(row) {
  const n = String((row && row.display_name) || '').trim();
  const id = row && row.id;
  return n && !n.includes('@') ? n : (id ? '用户' + id : '未登录用户');
}
function sessionUserFromRow(row) {
  const email = String(row.email || (row.provider === 'email' ? row.provider_user_id : '') || '');
  return {
    id: row.id, provider: row.provider, name: safeDisplayName(row), avatar: row.avatar_url || '',
    email, approved: row.approved == null ? true : !!Number(row.approved),
  };
}
function validAvatarDataUrl(value) {
  if (typeof value !== 'string' || value.length > 76000) return false;
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!m) return false;
  let bin;
  try { bin = atob(m[2]); } catch { return false; }
  if (!bin.length || bin.length > 50 * 1024) return false;
  const b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  if (m[1] === 'png') return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  if (m[1] === 'jpeg') return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (m[1] === 'webp') return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
  return false;
}


/* ---------- 登录（Google / GitHub / QQ / X / 邮箱验证码）与人机验证 Turnstile ---------- */
const SESSION_COOKIE = 'gzmetro_session';
const OAUTH_COOKIE = 'gzmetro_oauth';
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const STATE_TTL = 10 * 60 * 1000;
const EMAIL_CODE_TTL = 10 * 60 * 1000;
const EMAIL_SEND_WINDOW = 10 * 60 * 1000;
const EMAIL_MAX_PER_EMAIL = 5;
const EMAIL_MAX_PER_IP = 10;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

function bytesToBase64Url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomToken(n = 32) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return bytesToBase64Url(b);
}
async function sha256Hex(value) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function bytesToHex(bytes) {
  return Array.from(bytes).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex) {
  const h = String(hex || '');
  if (h.length % 2 || !/^[0-9a-f]*$/i.test(h)) return new Uint8Array();
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}
async function pbkdf2Hash(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: hexToBytes(saltHex), iterations: 100000, hash: 'SHA-256' }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}
function normUsername(v) { return String(v || '').trim(); }
function validUsername(v) {
  const s = normUsername(v);
  if (s.length < 2 || s.length > 24) return false;
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]+$/.test(s)) return false;
  if (/^(admin|administrator|system|root|gzmetro|管理员|游客)$/i.test(s)) return false;
  return true;
}
function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function getCookie(request, name) {
  const raw = String(request.headers.get('Cookie') || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
function sessionCookie(token, request, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return SESSION_COOKIE + '=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax' + secure +
    '; Max-Age=' + (maxAge != null ? maxAge : Math.floor(SESSION_TTL / 1000));
}
function oauthStateCookie(token, request, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return OAUTH_COOKIE + '=' + encodeURIComponent(token) + '; Path=/api/auth; HttpOnly; SameSite=Lax' + secure +
    '; Max-Age=' + (maxAge != null ? maxAge : Math.floor(STATE_TTL / 1000));
}
function cleanNext(value) {
  const s = String(value || '/');
  if (!s.startsWith('/') || s.startsWith('//') || /[\r\n]/.test(s)) return '/';
  return s.slice(0, 500);
}
function oauthBase(request, env) {
  return String((env && env.OAUTH_BASE_URL) || new URL(request.url).origin).replace(/\/+$/, '');
}
function oauthConfig(env) {
  return {
    google: { id: String(env.GOOGLE_CLIENT_ID || ''), secret: String(env.GOOGLE_CLIENT_SECRET || '') },
    qq: { id: String(env.QQ_APP_ID || ''), secret: String(env.QQ_APP_KEY || env.QQ_APP_SECRET || '') },
    x: { id: String(env.X_CLIENT_ID || ''), secret: String(env.X_CLIENT_SECRET || '') },
    github: { id: String(env.GITHUB_CLIENT_ID || ''), secret: String(env.GITHUB_CLIENT_SECRET || '') },
  };
}
function emailLoginEnabled(env) {
  return !!(env && env.RESEND_API_KEY && env.EMAIL_FROM);
}
function providerEnabled(env, provider) {
  const c = oauthConfig(env)[provider];
  return !!(c && c.id && c.secret);
}
async function getSessionUser(request, env) {
  if (!env.DB) return null;
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT u.id,u.provider,u.provider_user_id,u.display_name,u.avatar_url,p.email,COALESCE(la.approved,1) AS approved FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN user_profiles p ON p.user_id=u.id LEFT JOIN local_accounts la ON la.user_id=u.id WHERE s.token_hash=? AND s.expires_at>?'
  ).bind(tokenHash, Date.now()).first();
  if (!row) return null;
  return sessionUserFromRow(row);
}
async function authConfigResponse(env) {
  const cfg = oauthConfig(env);
  return {
    ok: true,
    turnstileSiteKey: String(env.TURNSTILE_SITE_KEY || ''),
    turnstile: !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET),
    contactEmail: String(env.ADMIN_CONTACT_EMAIL || env.ADMIN_EMAIL || ''),
    providers: {
      google: !!(cfg.google.id && cfg.google.secret),
      qq: !!(cfg.qq.id && cfg.qq.secret),
      x: !!(cfg.x.id && cfg.x.secret),
      github: !!(cfg.github.id && cfg.github.secret),
      email: emailLoginEnabled(env),
      local: true,
    },
  };
}
async function authMe(request, env) {
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  const user = await getSessionUser(request, env);
  return json({ ok: true, user }, 200, env);
}
function redirectResponse(location, extraHeaders) {
  return new Response(null, {
    status: 302,
    headers: Object.assign({ Location: location, 'Cache-Control': 'no-store' }, extraHeaders || {}),
  });
}
function authErrorRedirect(next, message) {
  const target = new URL(cleanNext(next), 'https://placeholder.invalid');
  target.searchParams.set('auth_error', message);
  return redirectResponse(target.pathname + target.search + target.hash);
}
async function startOAuth(request, env, provider) {
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  if (!['google', 'qq', 'x', 'github'].includes(provider)) return json({ ok: false, error: '不支持的登录方式' }, 404, env);
  const cfg = oauthConfig(env)[provider];
  if (!cfg || !cfg.id || !cfg.secret) return json({ ok: false, error: '该登录方式尚未配置' }, 503, env);
  const u = new URL(request.url);
  const next = cleanNext(u.searchParams.get('next'));
  const base = oauthBase(request, env);
  const redirectUri = base + '/api/auth/callback/' + provider;
  const state = randomToken(24);
  let codeVerifier = '';
  const now = Date.now();
  await env.DB.prepare('DELETE FROM oauth_states WHERE created_at<?').bind(now - STATE_TTL).run();
  await env.DB.prepare(
    'INSERT INTO oauth_states (state,provider,redirect_uri,code_verifier,next_path,created_at) VALUES (?,?,?,?,?,?)'
  ).bind(state, provider, redirectUri, '', next, now).run();
  let url;
  if (provider === 'google') {
    url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', cfg.id);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('prompt', 'select_account');
  } else if (provider === 'x') {
    codeVerifier = randomToken(48);
    const challenge = bytesToBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))));
    await env.DB.prepare('UPDATE oauth_states SET code_verifier=? WHERE state=?').bind(codeVerifier, state).run();
    url = new URL('https://twitter.com/i/oauth2/authorize');
    url.searchParams.set('client_id', cfg.id);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'users.read tweet.read');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
  } else if (provider === 'qq') {
    url = new URL('https://graph.qq.com/oauth2.0/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', cfg.id);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', 'get_user_info');
    url.searchParams.set('state', state);
  } else if (provider === 'github') {
    url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', cfg.id);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'read:user user:email');
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'true');
  } else {
    return json({ ok: false, error: '不支持的登录方式' }, 404, env);
  }
  return redirectResponse(url.toString(), { 'Set-Cookie': oauthStateCookie(state, request) });
}
async function exchangeGoogle(code, redirectUri, cfg) {
  const form = new URLSearchParams({
    code, client_id: cfg.id, client_secret: cfg.secret,
    redirect_uri: redirectUri, grant_type: 'authorization_code',
  });
  const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form,
  }, 10000);
  const t = await res.json();
  if (!res.ok || !t.access_token) throw new Error('Google 换取 token 失败');
  const infoRes = await fetchWithTimeout('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: 'Bearer ' + t.access_token, Accept: 'application/json' },
  }, 10000);
  const p = await infoRes.json();
  if (!infoRes.ok || !p.sub) throw new Error('Google 获取用户信息失败');
  return { provider: 'google', pid: String(p.sub), name: p.name || p.email || 'Google 用户', avatar: p.picture || '', email: p.email || '' };
}
async function exchangeX(code, redirectUri, cfg, codeVerifier) {
  const basic = btoa(cfg.id + ':' + cfg.secret);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  if (codeVerifier) form.set('code_verifier', codeVerifier);
  const res = await fetchWithTimeout('https://api.twitter.com/2/oauth2/token', {
    method: 'POST', headers: {
      Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json',
    }, body: form,
  }, 10000);
  const t = await res.json();
  if (!res.ok || !t.access_token) throw new Error('X 换取 token 失败');
  const infoRes = await fetchWithTimeout('https://api.twitter.com/2/users/me?user.fields=profile_image_url,name,username,confirmed_email', {
    headers: { Authorization: 'Bearer ' + t.access_token, Accept: 'application/json' },
  }, 10000);
  const p = await infoRes.json();
  if (!infoRes.ok || !p.data || !p.data.id) throw new Error('X 获取用户信息失败');
  return { provider: 'x', pid: String(p.data.id), name: p.data.name || p.data.username || 'X 用户', avatar: p.data.profile_image_url || '', email: p.data.confirmed_email || '' };
}
async function exchangeQq(code, redirectUri, cfg) {
  const tokenQuery = new URLSearchParams({
    grant_type: 'authorization_code', client_id: cfg.id, client_secret: cfg.secret,
    code, redirect_uri: redirectUri, fmt: 'json',
  });
  const tokenRes = await fetchWithTimeout('https://graph.qq.com/oauth2.0/token?' + tokenQuery.toString(), {
    headers: { Accept: 'application/json' },
  }, 10000);
  const tokenText = await tokenRes.text();
  let tokenData = null;
  try { tokenData = JSON.parse(tokenText); } catch {}
  if (!tokenRes.ok || !tokenData || !tokenData.access_token) {
    throw new Error('QQ 换取 token 失败' + (tokenData && tokenData.error_description ? '：' + tokenData.error_description : ''));
  }
  const meQuery = new URLSearchParams({ access_token: tokenData.access_token, fmt: 'json' });
  const meRes = await fetchWithTimeout('https://graph.qq.com/oauth2.0/me?' + meQuery.toString(), {
    headers: { Accept: 'application/json' },
  }, 10000);
  const meText = await meRes.text();
  let meData = null;
  try { meData = JSON.parse(meText); } catch {
    const m = meText.match(/callback\s*\(\s*(\{[\s\S]*\})\s*\)\s*;?\s*$/);
    if (m) { try { meData = JSON.parse(m[1]); } catch {} }
  }
  if (!meRes.ok || !meData || !meData.openid) throw new Error('QQ 获取用户标识失败');
  const userQuery = new URLSearchParams({
    access_token: tokenData.access_token, oauth_consumer_key: cfg.id, openid: meData.openid, fmt: 'json',
  });
  const userRes = await fetchWithTimeout('https://graph.qq.com/user/get_user_info?' + userQuery.toString(), {
    headers: { Accept: 'application/json' },
  }, 10000);
  const userText = await userRes.text();
  let userData = null;
  try { userData = JSON.parse(userText); } catch {}
  if (!userRes.ok || !userData || Number(userData.ret) !== 0) {
    throw new Error('QQ 获取用户信息失败' + (userData && userData.msg ? '：' + userData.msg : ''));
  }
  const avatar = userData.figureurl_qq_2 || userData.figureurl_qq_1 || userData.figureurl_2 || userData.figureurl_1 || '';
  return {
    provider: 'qq', pid: String(meData.openid), name: userData.nickname || 'QQ 用户',
    avatar, email: '',
  };
}
async function exchangeGithub(code, redirectUri, cfg) {
  const form = new URLSearchParams({ code, client_id: cfg.id, client_secret: cfg.secret, redirect_uri: redirectUri });
  const res = await fetchWithTimeout('https://github.com/login/oauth/access_token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form,
  }, 10000);
  const t = await res.json();
  if (!res.ok || !t.access_token) throw new Error('GitHub 换取 token 失败' + (t && t.error_description ? '：' + t.error_description : ''));
  const headers = { Authorization: 'Bearer ' + t.access_token, Accept: 'application/vnd.github+json', 'User-Agent': 'gzmetro-live' };
  const infoRes = await fetchWithTimeout('https://api.github.com/user', { headers }, 10000);
  const p = await infoRes.json();
  if (!infoRes.ok || !p.id) throw new Error('GitHub 获取用户信息失败');
  let email = p.email || '';
  if (!email) {
    try {
      const emailRes = await fetchWithTimeout('https://api.github.com/user/emails', { headers }, 10000);
      const emails = await emailRes.json();
      if (emailRes.ok && Array.isArray(emails)) {
        const pick = emails.find((e) => e && e.primary && e.verified && e.email) || emails.find((e) => e && e.verified && e.email) || emails.find((e) => e && e.email);
        email = pick ? pick.email : '';
      }
    } catch {}
  }
  return { provider: 'github', pid: String(p.id), name: p.name || p.login || 'GitHub 用户', avatar: p.avatar_url || '', email };
}
async function upsertUser(env, profile, now) {
  const provider = String(profile.provider || '');
  const pid = String(profile.pid || '');
  const email = normEmail(profile.email || (provider === 'email' ? pid : ''));
  const pName = String(profile.name || '').trim();
  const pAvatar = String(profile.avatar || '').trim();
  let row = await env.DB.prepare(
    'SELECT u.id,u.display_name,u.avatar_url,p.custom_name,p.custom_avatar,p.provider_name,p.provider_avatar,p.email AS profile_email FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.provider=? AND u.provider_user_id=?'
  ).bind(provider, pid).first();
  if (row) {
    const customName = Number(row.custom_name) || 0;
    const customAvatar = Number(row.custom_avatar) || 0;
    let name = customName ? row.display_name : (pName || row.display_name || '');
    if (!name || String(name).includes('@')) name = '用户' + row.id;
    let avatar = customAvatar ? row.avatar_url : (pAvatar || row.avatar_url || '');
    await env.DB.prepare('UPDATE users SET display_name=?,avatar_url=?,last_login_at=? WHERE id=?')
      .bind(name, avatar, now, row.id).run();
    const mergedEmail = email || row.profile_email || '';
    if (row.custom_name == null) {
      await env.DB.prepare('INSERT INTO user_profiles (user_id,email,provider_name,provider_avatar,updated_at) VALUES (?,?,?,?,?)')
        .bind(row.id, mergedEmail, pName, pAvatar, now).run();
    } else {
      await env.DB.prepare("UPDATE user_profiles SET email=CASE WHEN ?<>'' THEN ? ELSE email END,provider_name=?,provider_avatar=?,updated_at=? WHERE user_id=?")
        .bind(email, email, pName, pAvatar, now, row.id).run();
    }
    return row.id;
  }
  const initialName = pName && !String(pName).includes('@') ? pName : '用户';
  const ins = await env.DB.prepare(
    'INSERT INTO users (provider,provider_user_id,display_name,avatar_url,created_at,last_login_at) VALUES (?,?,?,?,?,?)'
  ).bind(provider, pid, initialName, pAvatar, now, now).run();
  let userId = ins && ins.meta && ins.meta.last_row_id;
  if (!userId) {
    row = await env.DB.prepare('SELECT id FROM users WHERE provider=? AND provider_user_id=?').bind(provider, pid).first();
    userId = row && row.id;
  }
  if (!userId) return null;
  const displayName = pName && !String(pName).includes('@') ? pName : '用户' + userId;
  await env.DB.prepare('UPDATE users SET display_name=? WHERE id=?').bind(displayName, userId).run();
  await env.DB.prepare('INSERT INTO user_profiles (user_id,email,provider_name,provider_avatar,updated_at) VALUES (?,?,?,?,?)')
    .bind(userId, email, pName, pAvatar, now).run();
  return userId;
}
async function createSession(env, userId, request, now) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now).run();
  await env.DB.prepare('INSERT INTO sessions (token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)')
    .bind(tokenHash, userId, now, now + SESSION_TTL).run();
  return sessionCookie(token, request);
}
async function oauthCallback(request, env, provider) {
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  if (!['google', 'qq', 'x', 'github'].includes(provider)) return json({ ok: false, error: '不支持的登录方式' }, 404, env);
  const u = new URL(request.url);
  const code = String(u.searchParams.get('code') || '');
  const state = String(u.searchParams.get('state') || '');
  if (!code || !state) return json({ ok: false, error: '缺少 code 或 state' }, 400, env);
  const stateCookie = getCookie(request, OAUTH_COOKIE);
  if (!stateCookie || stateCookie !== state) {
    return json({ ok: false, error: '登录状态校验失败，请重新登录' }, 400, env);
  }
  const st = await env.DB.prepare('SELECT * FROM oauth_states WHERE state=? AND provider=?').bind(state, provider).first();
  if (!st || Date.now() - Number(st.created_at) > STATE_TTL) return json({ ok: false, error: '登录状态已过期，请重新登录' }, 400, env);
  await env.DB.prepare('DELETE FROM oauth_states WHERE state=?').bind(state).run();
  const cfg = oauthConfig(env)[provider];
  if (!cfg || !cfg.id || !cfg.secret) return authErrorRedirect(st.next_path, '该登录方式尚未配置');
  let profile;
  try {
    if (provider === 'google') profile = await exchangeGoogle(code, st.redirect_uri, cfg);
    else if (provider === 'x') profile = await exchangeX(code, st.redirect_uri, cfg, st.code_verifier);
    else if (provider === 'github') profile = await exchangeGithub(code, st.redirect_uri, cfg);
    else if (provider === 'qq') profile = await exchangeQq(code, st.redirect_uri, cfg);
    else throw new Error('不支持的登录方式');
  } catch (e) {
    return authErrorRedirect(st.next_path, String(e && e.message || e));
  }
  const now = Date.now();
  const userId = await upsertUser(env, profile, now);
  if (!userId) return authErrorRedirect(st.next_path, '创建账号失败');
  const cookie = await createSession(env, userId, request, now);
  return redirectResponse(cleanNext(st.next_path), { 'Set-Cookie': cookie });
}
async function authLogout(request, env) {
  const bad = originError(request, env);
  if (bad) return bad;
  if (env.DB) {
    const token = getCookie(request, SESSION_COOKIE);
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256Hex(token)).run();
  }
  return json({ ok: true }, 200, env, { 'Set-Cookie': sessionCookie('', request, 0) });
}
function normEmail(v) {
  return String(v || '').trim().toLowerCase().slice(0, 254);
}
function validEmail(email) {
  return email.length <= 254 && EMAIL_RE.test(email);
}
function genEmailCode() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, '0');
}
async function hashEmailCode(env, email, code) {
  return sha256Hex(String(code) + '|' + email + '|' + String(env.EMAIL_SALT || env.IP_SALT || 'gzmetro-email'));
}
async function sendEmailCode(env, email, code) {
  const html = '<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.7;color:#1f2430">' +
    '<h2 style="margin:0 0 12px">广州地铁推演登录验证码</h2>' +
    '<p>你的验证码是：</p>' +
    '<p style="font-size:30px;letter-spacing:6px;font-weight:700;margin:12px 0">' + code + '</p>' +
    '<p>10 分钟内有效，请勿转告他人。如果不是你本人操作，可以忽略这封邮件。</p>' +
    '<p style="color:#6b7280;font-size:12px">广州地铁 · 运行推演（非官方站点）</p></div>';
  const res = await fetchWithTimeout('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + String(env.RESEND_API_KEY || ''),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      from: String(env.EMAIL_FROM || ''),
      to: [email],
      subject: '广州地铁推演登录验证码',
      html,
    }),
  }, 10000);
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch {}
    throw new Error('Resend 发送失败 ' + res.status + (detail ? '：' + detail : ''));
  }
}
async function emailStart(request, env) {
  const bad = originError(request, env);
  if (bad) return bad;
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  if (!emailLoginEnabled(env)) return json({ ok: false, error: '邮箱登录尚未配置（缺少 RESEND_API_KEY 或 EMAIL_FROM）' }, 503, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const email = normEmail(body.email);
  if (!validEmail(email)) return json({ ok: false, error: '请输入有效的邮箱地址' }, 400, env);
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const tv = await verifyTurnstile(env, body.turnstileToken, ip);
  if (!tv.ok) return json({ ok: false, code: 'TURNSTILE_FAILED', error: tv.error }, tv.status, env);
  const now = Date.now();
  const ipHash = await hash(ip + '|' + (env.IP_SALT || 'gzmetro-sync'));
  try {
    const last = await env.DB.prepare('SELECT created_at FROM email_codes WHERE email=? ORDER BY created_at DESC LIMIT 1').bind(email).first();
    if (last && now - Number(last.created_at) < 60 * 1000) {
      return json({ ok: false, code: 'RATE_LIMITED', error: '验证码发送太频繁，请 60 秒后再试' }, 429, env);
    }
    const cntEmail = await env.DB.prepare('SELECT COUNT(*) AS n FROM email_codes WHERE email=? AND created_at>=?').bind(email, now - EMAIL_SEND_WINDOW).first();
    if (Number((cntEmail && cntEmail.n) || 0) >= EMAIL_MAX_PER_EMAIL) {
      return json({ ok: false, code: 'RATE_LIMITED', error: '验证码发送次数过多，请稍后再试' }, 429, env);
    }
    const cntIp = await env.DB.prepare('SELECT COUNT(*) AS n FROM email_codes WHERE ip_hash=? AND created_at>=?').bind(ipHash, now - EMAIL_SEND_WINDOW).first();
    if (Number((cntIp && cntIp.n) || 0) >= EMAIL_MAX_PER_IP) {
      return json({ ok: false, code: 'RATE_LIMITED', error: '验证码发送次数过多，请稍后再试' }, 429, env);
    }
    const code = genEmailCode();
    const codeHash = await hashEmailCode(env, email, code);
    await env.DB.prepare('DELETE FROM email_codes WHERE email=?').bind(email).run();
    await env.DB.prepare(
      'INSERT INTO email_codes (email,code_hash,expires_at,attempts,created_at,ip_hash) VALUES (?,?,?,?,?,?)'
    ).bind(email, codeHash, now + EMAIL_CODE_TTL, 0, now, ipHash).run();
    try {
      await sendEmailCode(env, email, code);
    } catch (e) {
      await env.DB.prepare('DELETE FROM email_codes WHERE email=? AND code_hash=?').bind(email, codeHash).run();
      return json({ ok: false, error: '验证码邮件发送失败，请稍后再试' }, 502, env);
    }
    return json({ ok: true, sent: true, expiresIn: Math.floor(EMAIL_CODE_TTL / 1000) }, 200, env);
  } catch (e) {
    return json({ ok: false, error: '验证码发送失败，请稍后再试' }, 500, env);
  }
}
async function emailVerify(request, env) {
  const bad = originError(request, env);
  if (bad) return bad;
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const email = normEmail(body.email);
  const code = String(body.code || '').trim();
  if (!validEmail(email)) return json({ ok: false, error: '请输入有效的邮箱地址' }, 400, env);
  if (!/^\d{6}$/.test(code)) return json({ ok: false, error: '请输入 6 位验证码' }, 400, env);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT * FROM email_codes WHERE email=? ORDER BY created_at DESC LIMIT 1').bind(email).first();
  if (!row) return json({ ok: false, error: '验证码已过期或不存在，请重新获取' }, 400, env);
  if (Number(row.expires_at) < now) {
    await env.DB.prepare('DELETE FROM email_codes WHERE email=?').bind(email).run();
    return json({ ok: false, error: '验证码已过期，请重新获取' }, 400, env);
  }
  if (Number(row.attempts) >= 5) {
    await env.DB.prepare('DELETE FROM email_codes WHERE email=?').bind(email).run();
    return json({ ok: false, error: '验证码尝试次数过多，请重新获取' }, 400, env);
  }
  const codeHash = await hashEmailCode(env, email, code);
  if (codeHash !== row.code_hash) {
    await env.DB.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE id=?').bind(row.id).run();
    const left = 5 - (Number(row.attempts) + 1);
    return json({ ok: false, error: left > 0 ? '验证码不正确，还可以再试 ' + left + ' 次' : '验证码错误次数过多，请重新获取' }, 401, env);
  }
  await env.DB.prepare('DELETE FROM email_codes WHERE email=?').bind(email).run();
  const userId = await upsertUser(env, { provider: 'email', pid: email, name: '', avatar: '', email }, now);
  if (!userId) return json({ ok: false, error: '创建账号失败' }, 500, env);
  const cookie = await createSession(env, userId, request, now);
  const urow = await env.DB.prepare(
    'SELECT u.id,u.provider,u.provider_user_id,u.display_name,u.avatar_url,p.email AS email FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.id=?'
  ).bind(userId).first();
  const user = urow ? sessionUserFromRow(urow) : { id: userId, provider: 'email', name: '用户' + userId, avatar: '', email };
  return json({ ok: true, user }, 200, env, { 'Set-Cookie': cookie });
}
async function registerLocal(request, env) {
  const bad = originError(request, env);
  if (bad) return bad;
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const username = normUsername(body.username);
  const usernameLc = username.toLowerCase();
  const email = normEmail(body.email);
  const emailLc = email.toLowerCase();
  const password = String(body.password || '');
  if (!validUsername(username)) return json({ ok: false, error: '用户名需为 2–24 位中文、字母、数字或下划线，且不能是保留名' }, 400, env);
  if (!validEmail(email)) return json({ ok: false, error: '请填写有效的联系邮箱（管理员同意邮箱时使用，不公开）' }, 400, env);
  if (password.length < 8 || password.length > 72) return json({ ok: false, error: '密码需为 8–72 位' }, 400, env);
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const tv = await verifyTurnstile(env, body.turnstileToken, ip);
  if (!tv.ok) return json({ ok: false, code: 'TURNSTILE_FAILED', error: tv.error }, tv.status, env);
  const now = Date.now();
  const ipHash = await hash(ip + '|' + (env.IP_SALT || 'gzmetro-sync'));
  let userId = null;
  try {
    const dup = await env.DB.prepare('SELECT user_id FROM local_accounts WHERE username_lc=?').bind(usernameLc).first();
    if (dup) return json({ ok: false, code: 'USERNAME_TAKEN', error: '用户名已被使用' }, 409, env);
    const salt = randomHex(16);
    const passwordHash = await pbkdf2Hash(password, salt);
    const ins = await env.DB.prepare(
      'INSERT INTO users (provider,provider_user_id,display_name,avatar_url,created_at,last_login_at) VALUES (?,?,?,?,?,?)'
    ).bind('local', usernameLc, username, '', now, now).run();
    userId = ins && ins.meta && ins.meta.last_row_id;
    if (!userId) {
      const row = await env.DB.prepare('SELECT id FROM users WHERE provider=? AND provider_user_id=?').bind('local', usernameLc).first();
      userId = row && row.id;
    }
    if (!userId) throw new Error('创建账号失败');
    await env.DB.prepare(
      'INSERT INTO local_accounts (user_id,username,username_lc,email,email_lc,password_hash,password_salt,approved,ip_hash,created_at,approved_at) VALUES (?,?,?,?,?,?,?,0,?,?,0)'
    ).bind(userId, username, usernameLc, email, emailLc, passwordHash, salt, ipHash, now).run();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO user_profiles (user_id,email,provider_name,provider_avatar,custom_name,custom_avatar,updated_at) VALUES (?,?,?,?,0,0,?)'
    ).bind(userId, email, username, '', now).run();
    const urow = await env.DB.prepare(
      'SELECT u.id,u.provider,u.provider_user_id,u.display_name,u.avatar_url,p.email,la.approved FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id LEFT JOIN local_accounts la ON la.user_id=u.id WHERE u.id=?'
    ).bind(userId).first();
    const cookie = await createSession(env, userId, request, now);
    const user = urow ? sessionUserFromRow(urow) : { id: userId, provider: 'local', name: username, avatar: '', email, approved: false };
    return json({ ok: true, user, pendingEmailApproval: true, message: '注册成功，已自动登录。请用你自己的邮箱给管理员发确认邮件；管理员在后台同意邮箱后即可提交校正、删班等操作。' }, 201, env, { 'Set-Cookie': cookie });
  } catch (e) {
    try {
      if (userId) {
        await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(userId).run();
        await env.DB.prepare('DELETE FROM local_accounts WHERE user_id=?').bind(userId).run();
        await env.DB.prepare('DELETE FROM user_profiles WHERE user_id=?').bind(userId).run();
        await env.DB.prepare('DELETE FROM users WHERE id=?').bind(userId).run();
      }
    } catch (_) {}
    const msg = String(e && e.message || e);
    if (/UNIQUE|constraint/i.test(msg)) return json({ ok: false, code: 'USERNAME_TAKEN', error: '用户名已被使用' }, 409, env);
    if (msg === '创建账号失败') return json({ ok: false, error: msg }, 500, env);
    return json({ ok: false, error: '注册失败：' + msg }, 500, env);
  }
}
async function loginLocal(request, env) {
  const bad = originError(request, env);
  if (bad) return bad;
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const username = normUsername(body.username);
  const password = String(body.password || '');
  if (!username || !password) return json({ ok: false, error: '请输入用户名和密码' }, 400, env);
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const tv = await verifyTurnstile(env, body.turnstileToken, ip);
  if (!tv.ok) return json({ ok: false, code: 'TURNSTILE_FAILED', error: tv.error }, tv.status, env);
  const row = await env.DB.prepare(
    'SELECT u.id,u.provider,u.provider_user_id,u.display_name,u.avatar_url,p.email,la.password_hash,la.password_salt,la.approved FROM local_accounts la JOIN users u ON u.id=la.user_id LEFT JOIN user_profiles p ON p.user_id=u.id WHERE la.username_lc=?'
  ).bind(username.toLowerCase()).first();
  if (!row) return json({ ok: false, error: '用户名或密码错误' }, 401, env);
  const hash = await pbkdf2Hash(password, row.password_salt);
  if (hash !== row.password_hash) return json({ ok: false, error: '用户名或密码错误' }, 401, env);
  const now = Date.now();
  await env.DB.prepare('UPDATE users SET last_login_at=? WHERE id=?').bind(now, row.id).run();
  const cookie = await createSession(env, row.id, request, now);
  return json({ ok: true, user: sessionUserFromRow(row) }, 200, env, { 'Set-Cookie': cookie });
}
function adminKeyOk(request, env) {
  const expected = String(env.ADMIN_KEY || '');
  const got = String(request.headers.get('X-Admin-Key') || '');
  if (!expected || !got || expected.length !== got.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}
async function adminPending(request, env) {
  if (!env.ADMIN_KEY) return json({ ok: false, error: '未配置 ADMIN_KEY' }, 503, env);
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  if (!adminKeyOk(request, env)) return json({ ok: false, error: '管理员密钥错误' }, 401, env);
  const r = await env.DB.prepare(
    'SELECT la.user_id,la.username,la.email,la.approved,la.created_at,u.display_name FROM local_accounts la JOIN users u ON u.id=la.user_id WHERE la.approved=0 ORDER BY la.created_at DESC LIMIT 100'
  ).all();
  return json({ ok: true, items: ((r && r.results) || []).map((x) => ({ userId: Number(x.user_id), username: x.username, email: x.email || '', createdAt: Number(x.created_at) || 0 })) }, 200, env);
}
async function adminReview(request, env, approve) {
  if (!env.ADMIN_KEY) return json({ ok: false, error: '未配置 ADMIN_KEY' }, 503, env);
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  if (!adminKeyOk(request, env)) return json({ ok: false, error: '管理员密钥错误' }, 401, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const userId = Number(body.userId);
  if (!Number.isInteger(userId) || userId <= 0) return json({ ok: false, error: '缺少 userId' }, 400, env);
  const row = await env.DB.prepare('SELECT user_id,approved FROM local_accounts WHERE user_id=?').bind(userId).first();
  if (!row) return json({ ok: false, error: '找不到这个注册账号' }, 404, env);
  if (approve) {
    if (!Number(row.approved)) {
      await env.DB.prepare('UPDATE local_accounts SET approved=1,approved_at=? WHERE user_id=?').bind(Date.now(), userId).run();
    }
    return json({ ok: true, userId, approved: true }, 200, env);
  }
  if (Number(row.approved)) return json({ ok: false, error: '已通过审核的账号不能在这里拒绝' }, 409, env);
  await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(userId).run();
  await env.DB.prepare('DELETE FROM user_profiles WHERE user_id=?').bind(userId).run();
  await env.DB.prepare('DELETE FROM local_accounts WHERE user_id=?').bind(userId).run();
  await env.DB.prepare('DELETE FROM users WHERE id=?').bind(userId).run();
  return json({ ok: true, userId, rejected: true }, 200, env);
}
async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return { ok: false, status: 503, error: '未配置 Turnstile Secret' };
  if (!String(token || '').trim()) return { ok: false, status: 400, error: '请先完成人机验证' };
  let res;
  try {
    const form = new URLSearchParams({ secret: String(env.TURNSTILE_SECRET), response: String(token) });
    if (ip && ip !== 'local') form.set('remoteip', ip);
    res = await fetchWithTimeout('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form,
    }, 8000);
  } catch { return { ok: false, status: 503, error: '人机验证服务连接失败' }; }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok || !data || data.success !== true) return { ok: false, status: 403, error: '人机验证失败，请重试' };
  return { ok: true };
}

async function profileUpdate(request, env) {
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  const bad = originError(request, env);
  if (bad) return bad;
  const user = await getSessionUser(request, env);
  if (!user) return json({ ok: false, code: 'AUTH_REQUIRED', error: '请先登录后再修改资料' }, 401, env);
  if (user.approved === false) return json({ ok: false, code: 'PENDING_APPROVAL', error: '邮箱待管理员同意后才能修改资料' }, 403, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const tv = await verifyTurnstile(env, body.turnstileToken, ip);
  if (!tv.ok) return json({ ok: false, code: 'TURNSTILE_FAILED', error: tv.error }, tv.status, env);
  const hasName = body.name !== undefined && body.name !== null;
  let newName = null;
  if (hasName) {
    newName = String(body.name).trim();
    if (!newName || newName.length > 24 || /[\u0000-\u001f\u007f<>]/.test(newName)) {
      return json({ ok: false, error: '昵称需为 1–24 个字符，且不能包含控制字符或尖括号' }, 400, env);
    }
  }
  let avatarMode = 'keep';
  if (body.avatarReset === true) avatarMode = 'reset';
  else if (body.avatarData !== undefined && body.avatarData !== null && body.avatarData !== '') {
    if (!validAvatarDataUrl(body.avatarData)) return json({ ok: false, error: '头像需为 50KB 以内的 PNG/JPEG/WebP 图片' }, 400, env);
    avatarMode = 'set';
  }
  if (!hasName && avatarMode === 'keep') return json({ ok: false, error: '没有要保存的资料' }, 400, env);
  const now = Date.now();
  const row = await env.DB.prepare(
    'SELECT u.id,u.provider,u.provider_user_id,u.display_name,u.avatar_url,p.email,p.provider_name,p.provider_avatar FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.id=?'
  ).bind(user.id).first();
  if (!row) return json({ ok: false, error: '账号不存在' }, 404, env);
  const initialEmail = row.email || (row.provider === 'email' ? row.provider_user_id : '');
  const providerName = row.provider_name || (row.display_name && !String(row.display_name).includes('@') ? row.display_name : '');
  await env.DB.prepare(
    'INSERT OR IGNORE INTO user_profiles (user_id,email,provider_name,provider_avatar,custom_name,custom_avatar,updated_at) VALUES (?,?,?,?,0,0,?)'
  ).bind(row.id, initialEmail, providerName, row.avatar_url || '', now).run();
  if (hasName) {
    await env.DB.prepare('UPDATE users SET display_name=? WHERE id=?').bind(newName, row.id).run();
    await env.DB.prepare('UPDATE user_profiles SET custom_name=1,updated_at=? WHERE user_id=?').bind(now, row.id).run();
  }
  if (avatarMode === 'set') {
    await env.DB.prepare('UPDATE users SET avatar_url=? WHERE id=?').bind(body.avatarData, row.id).run();
    await env.DB.prepare('UPDATE user_profiles SET custom_avatar=1,updated_at=? WHERE user_id=?').bind(now, row.id).run();
  } else if (avatarMode === 'reset') {
    const defaultAvatar = row.provider_avatar || '';
    await env.DB.prepare('UPDATE users SET avatar_url=? WHERE id=?').bind(defaultAvatar, row.id).run();
    await env.DB.prepare('UPDATE user_profiles SET custom_avatar=0,updated_at=? WHERE user_id=?').bind(now, row.id).run();
  }
  const updated = await getSessionUser(request, env);
  return json({ ok: true, user: updated }, 200, env);
}

const EVENT_SELECT = "SELECT e.*,u.provider,u.display_name,u.avatar_url,u.provider_user_id,p.email,EXISTS(SELECT 1 FROM trip_events r WHERE r.action='restore' AND r.ref_event_id=e.id) AS restored FROM trip_events e LEFT JOIN users u ON u.id=e.user_id LEFT JOIN user_profiles p ON p.user_id=e.user_id";
function publicEvent(row) {
  const email = row.provider === 'local' ? '' : (row.email || (row.provider === 'email' ? row.provider_user_id : ''));
  const name = row.display_name && !String(row.display_name).includes('@') ? String(row.display_name) : (row.user_id ? '用户' + row.user_id : '系统记录');
  return {
    id: Number(row.id), action: row.action, lineId: row.line_id, lineName: row.line_name || '',
    dirTo: row.dir_to, dirName: row.dir_name || '', serviceDate: row.service_date,
    stationIdx: Number(row.station_idx) || 0, stationName: row.station_name || '',
    tripNo: row.trip_no || '', dep: Number(row.dep) || 0, express: !!Number(row.express),
    actualMin: row.actual_min == null ? null : Number(row.actual_min),
    baseEta: row.base_eta == null ? null : Number(row.base_eta),
    shift: row.shift == null ? null : Number(row.shift),
    resultShift: row.result_shift == null ? null : Number(row.result_shift),
    resultCount: Number(row.result_count) || 0,
    refEventId: row.ref_event_id == null ? null : Number(row.ref_event_id),
    restored: !!Number(row.restored),
    createdAt: Number(row.created_at) || 0,
    actor: {
      name,
      avatar: row.avatar_url || '',
      maskedEmail: maskEmail(email),
      provider: row.provider || '',
    },
  };
}
async function appendTripEvent(env, e) {
  const res = await env.DB.prepare(
    'INSERT INTO trip_events (line_id,line_name,dir_to,dir_name,service_date,station_idx,station_name,action,trip_no,dep,express,user_id,actual_min,base_eta,shift,result_shift,result_count,ref_event_id,ip_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(
    e.line_id, e.line_name || '', e.dir_to, e.dir_name || '', e.service_date,
    Number(e.station_idx) || 0, e.station_name || '', e.action, e.trip_no || '',
    Number.isFinite(Number(e.dep)) ? Number(e.dep) : 0,
    e.express ? 1 : 0, e.user_id == null ? null : e.user_id,
    e.actual_min == null ? null : e.actual_min, e.base_eta == null ? null : e.base_eta,
    e.shift == null ? null : e.shift, e.result_shift == null ? null : e.result_shift,
    Number(e.result_count) || 0, e.ref_event_id == null ? null : e.ref_event_id,
    e.ip_hash || '', Number(e.created_at) || Date.now()
  ).run();
  return (res && res.meta && res.meta.last_row_id) || (res && res.lastInsertRowid) || null;
}
async function eventsList(request, env) {
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  const u = new URL(request.url);
  const line = String(u.searchParams.get('line') || '');
  const action = String(u.searchParams.get('action') || '');
  const limit = Math.min(50, Math.max(1, parseInt(u.searchParams.get('limit') || '20', 10) || 20));
  const before = Number(u.searchParams.get('before') || 0);
  if (line && !/^[A-Za-z0-9_-]{1,32}$/.test(line)) return json({ ok: false, error: '线路参数不合法' }, 400, env);
  if (action && !['correction', 'drop', 'restore'].includes(action)) return json({ ok: false, error: '操作类型不合法' }, 400, env);
  let where = '1=1';
  const params = [];
  if (line) { where += ' AND e.line_id=?'; params.push(line); }
  if (action) { where += ' AND e.action=?'; params.push(action); }
  if (Number.isFinite(before) && before > 0) { where += ' AND e.id<?'; params.push(Math.floor(before)); }
  const r = await env.DB.prepare(EVENT_SELECT + ' WHERE ' + where + ' ORDER BY e.id DESC LIMIT ?')
    .bind(...params, limit + 1).all();
  const list = (r && r.results) || [];
  const hasMore = list.length > limit;
  const items = list.slice(0, limit).map(publicEvent);
  return json({ ok: true, events: items, hasMore, nextBefore: items.length ? items[items.length - 1].id : null }, 200, env);
}
async function restoreEvent(request, env) {
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  const bad = originError(request, env);
  if (bad) return bad;
  const user = await getSessionUser(request, env);
  if (!user) return json({ ok: false, code: 'AUTH_REQUIRED', error: '请先登录后再恢复删班' }, 401, env);
  if (user.approved === false) return json({ ok: false, code: 'PENDING_APPROVAL', error: '邮箱待管理员同意后才能恢复删班' }, 403, env);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const tv = await verifyTurnstile(env, body.turnstileToken, ip);
  if (!tv.ok) return json({ ok: false, code: 'TURNSTILE_FAILED', error: tv.error }, tv.status, env);
  const eventId = Number(body.eventId);
  if (!Number.isInteger(eventId) || eventId <= 0) return json({ ok: false, error: '缺少要恢复的删班记录' }, 400, env);
  const ev = await env.DB.prepare('SELECT * FROM trip_events WHERE id=?').bind(eventId).first();
  if (!ev) return json({ ok: false, error: '找不到这条删班记录' }, 404, env);
  if (ev.action !== 'drop') return json({ ok: false, error: '只有删班记录可以恢复' }, 400, env);
  const already = await env.DB.prepare("SELECT id FROM trip_events WHERE action='restore' AND ref_event_id=? LIMIT 1").bind(ev.id).first();
  if (already) return json({ ok: false, error: '这班已经恢复过了' }, 409, env);
  const ipHash = await hash(ip + '|' + (env.IP_SALT || 'gzmetro-sync'));
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM trip_events WHERE ip_hash=? AND created_at>=?').bind(ipHash, Date.now() - RATE_WINDOW).first();
  if (Number((c && c.n) || 0) >= RATE_MAX) return json({ ok: false, error: '提交太频繁，请一分钟后再试' }, 429, env);
  const now = Date.now();
  const tag = ('DROP:' + (ev.trip_no || '')).slice(0, 40);
  await env.DB.prepare('DELETE FROM reports WHERE line_id=? AND dir_to=? AND service_date=? AND shift=-999 AND station_name=? AND base_eta=?')
    .bind(ev.line_id, ev.dir_to, ev.service_date, tag, ev.dep).run();
  const newId = await appendTripEvent(env, {
    line_id: ev.line_id, line_name: ev.line_name, dir_to: ev.dir_to, dir_name: ev.dir_name,
    service_date: ev.service_date, station_idx: ev.station_idx, station_name: ev.station_name,
    action: 'restore', trip_no: ev.trip_no, dep: ev.dep, express: ev.express, user_id: user.id,
    actual_min: null, base_eta: null, shift: null, result_shift: null, result_count: 0,
    ref_event_id: ev.id, ip_hash: ipHash, created_at: now,
  });
  const row = await env.DB.prepare(EVENT_SELECT + ' WHERE e.id=?').bind(newId).first();
  return json({ ok: true, event: row ? publicEvent(row) : null }, 200, env);
}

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
  if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 503, env);
  const bad = originError(request, env);
  if (bad) return bad;
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400, env); }
  const ip = request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'local';
  const user = await getSessionUser(request, env);
  if (!user) {
    return json({ ok: false, code: 'AUTH_REQUIRED', error: '请先使用 Google / GitHub / QQ / X / 邮箱 / 用户名密码登录后再提交校正或删班' }, 401, env);
  }
  if (user.approved === false) return json({ ok: false, code: 'PENDING_APPROVAL', error: '邮箱待管理员同意后才能提交校正或删班' }, 403, env);
  const tv = await verifyTurnstile(env, body.turnstileToken, ip);
  if (!tv.ok) return json({ ok: false, code: 'TURNSTILE_FAILED', error: tv.error }, tv.status, env);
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
  const calDep = Number(body.dep);
  const lineName = cleanLabel(body.lineName, 40);
  const dirName = cleanLabel(body.dirName, 40);
  const express = body.express === true || /\|E$/.test(dir);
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
  const ipHash = await hash(ip + '|' + (env.IP_SALT || 'gzmetro-sync'));
  const c = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM reports WHERE ip_hash=? AND created_at>=?'
  ).bind(ipHash, Date.now() - RATE_WINDOW).first();
  if (Number((c && c.n) || 0) >= RATE_MAX) {
    return json({ ok: false, error: '提交太频繁，请一分钟后再试' }, 429, env);
  }
  const now = Date.now();
  let eventId = null;
  let shift = null;
  if (isDrop) {
    const tag = ('DROP:' + tripNo).slice(0, 40);
    await env.DB.prepare(
      'INSERT INTO reports (line_id,dir_to,station_idx,station_name,service_date,base_eta,actual_min,shift,client_id,ip_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(line, dir, idx, tag, date, dropDep, 0, -999, cid, ipHash, now).run();
    eventId = await appendTripEvent(env, {
      line_id: line, line_name: lineName, dir_to: dir, dir_name: dirName,
      service_date: date, station_idx: idx, station_name: name, action: 'drop',
      trip_no: tripNo, dep: dropDep, express, user_id: user.id,
      actual_min: null, base_eta: null, shift: null, result_shift: null, result_count: 0,
      ref_event_id: null, ip_hash: ipHash, created_at: now,
    });
  } else {
    shift = Math.round(Math.max(-60, Math.min(60, actual - baseEta)) * 10) / 10;
    await env.DB.prepare(
      'INSERT INTO reports (line_id,dir_to,station_idx,station_name,service_date,base_eta,actual_min,shift,client_id,ip_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(line, dir, idx, name, date, baseEta, actual, shift, cid, ipHash, now).run();
  }
  const a = await aggregate(env.DB, line, dir, date);
  if (!isDrop) {
    eventId = await appendTripEvent(env, {
      line_id: line, line_name: lineName, dir_to: dir, dir_name: dirName,
      service_date: date, station_idx: idx, station_name: name, action: 'correction',
      trip_no: tripNo, dep: Number.isFinite(calDep) && calDep >= 0 && calDep <= 1800 ? calDep : 0,
      express, user_id: user.id, actual_min: actual, base_eta: baseEta, shift,
      result_shift: a.shift, result_count: a.count, ref_event_id: null,
      ip_hash: ipHash, created_at: now,
    });
  }
  return json(Object.assign({ ok: true, line, dir, date, eventId }, a), 200, env);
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

const NOTICE_KEYWORDS = /停止对外服务|暂停服务|暂停运营|停止服务|关闭|封闭|飞站|不停站通过|越站|中断|延误|恢复|调整|压缩|加开|短线|间隔|增运力|延长|提前|提早|首班|末班|马拉松|广马|时刻表|运营调整/;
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
  let m = text.match(/(?:运营开始|开始运营|首班车?)\s*(?:至|到|-|—)\s*(\d{1,2}):(\d{2})/);
  if (m) { const end = clockAt(m[1], m[2]); if (end !== null) return { start: 0, end }; }
  m = text.match(/(?:提早|提前)(?:至|到)\s*(\d{1,2}):(\d{2})/);
  if (m) { const start = clockAt(m[1], m[2]); if (start !== null) return { start, end: 23 * 60 + 59 }; }
  m = text.match(/(?:每天)?\s*(\d{1,2}):(\d{2})\s*(?:至|到|-|—)\s*(?:运营结束|运营时间结束|末班车|收车)/);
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
      ['知识城线', '十四号线(知识城)'], ['14号线知识城', '十四号线(知识城)'],
      ['十四号线知识城', '十四号线(知识城)'], ['3北线', '三北线'], ['三北线', '三北线'],
    ]);
    for (const line of lines) {
      const name = String(line.name || '');
      const code = String(line.code || '');
      if (/^\d+$/.test(code) && !name.includes('(') && !name.includes('（')) aliases.set(code + '号线', name);
      if (/^\d+$/.test(code) && name.includes('(')) aliases.set(code + '号线(' + name.slice(name.indexOf('(') + 1).replace(/\)$/, '') + ')', name);
    }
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

function resolveNoticeLine(token, index) {
  if (!token) return '';
  if (index.aliases.has(token)) return index.aliases.get(token);
  if (index.lineNames.includes(token)) return token;
  return '';
}

function lineHits(text, index) {
  const hits = new Set();
  const raw = String(text || '').replace(/[（(]\s*含\s*三北\s*[）)]/g, '、三北');
  let work = raw;
  const candidates = [];
  for (const n of index.lineNames) candidates.push([n, n]);
  for (const [k, v] of index.aliases) candidates.push([k, v]);
  candidates.sort((a, b) => b[0].length - a[0].length);
  for (const [k, v] of candidates) {
    if (!k || !work.includes(k)) continue;
    hits.add(v);
    work = work.split(k).join('　');
  }
  for (const re of [
    /(\d{1,2})\s*(?:、|,|，|和|及|与|\/)\s*(\d{1,2})\s*号线/g,
    /([一二三四五六七八九十]{1,2})\s*(?:、|,|，|和|及|与|\/)\s*([一二三四五六七八九十]{1,2})\s*号线/g,
  ]) {
    let m;
    while ((m = re.exec(raw))) {
      for (const n of [m[1], m[2]]) {
        const v = resolveNoticeLine(n + '号线', index);
        if (v) hits.add(v);
      }
    }
  }
  const tok = '(?:\\d{1,2}|[一二三四五六七八九十]{1,3}|三北)';
  const listRe = new RegExp('(' + tok + '(?:\\s*(?:、|,|，|和|及|与|以及|/|\\/)\\s*' + tok + ')*)\\s*(?:等)?\\s*号线', 'g');
  let lm;
  while ((lm = listRe.exec(raw))) {
    for (const part of lm[1].split(/(?:以及|[、,，和及与/])/)) {
      const t = part.trim();
      if (!t) continue;
      const v = t === '三北' ? resolveNoticeLine('三北线', index) : resolveNoticeLine(t + '号线', index);
      if (v) hits.add(v);
    }
  }
  return Array.from(hits);
}

function effectFromText(text) {
  if (/(全线|整条线|线路).{0,8}(中断|停运|暂停运营|停止运营)/.test(text) || /(?:中断|停运|暂停运营)/.test(text)) return 'suspended';
  if (/停止对外服务|暂停服务|停止服务|关闭|封闭/.test(text)) return 'closed';
  if (/飞站|不停站通过|越站|不停站/.test(text)) return 'skip';
  if (/行车间隔|压缩(?:至|到)|加开|增开|短线车|短线|快普车|时刻表|增加上线|增运力|延长|提前|提早|首班车|末班车/.test(text)) return 'adjust';
  return '';
}

function compactNoticeText(text) {
  return String(text || '')
    .replace(/(\d)\s+(?=\d)/g, '$1')
    .replace(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, '$1月$2日')
    .replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2')
    .replace(/(\d)\s+(?=年|月|日)/g, '$1');
}

function articleText(html) {
  const i = String(html || '').indexOf('id="vsb_content"');
  return compactNoticeText(stripHtml(i >= 0 ? String(html).slice(i) : html));
}

function splitSentences(text) {
  return String(text || '').split(/[。；;！？!?\n\r]+/).map((s) => s.trim()).filter(Boolean);
}

function parseNoticeDoc(html, url, index, nowParts) {
  const title = noticeTitle(html);
  const text = articleText(html);
  if (!text || !title) return [];
  if (AFFIX_ONLY.test(text) && !/(停止对外服务|暂停服务|飞站|不停站通过|关闭|封闭|行车间隔|加开|短线|增运力)/.test(text)) return [];
  const out = [];
  const docDates = dateRangesFromText(text, nowParts);
  let lastDates = [];
  for (const sentence of splitSentences(text)) {
    const sentenceDates = dateRangesFromText(sentence, nowParts);
    if (sentenceDates.length) lastDates = sentenceDates;
    const effect = effectFromText(sentence);
    if (!effect) continue;
    const stations = stationHits(sentence, index);
    const linesSet = new Set(lineHits(sentence, index));
    if (effect === 'adjust' && /全线网/.test(sentence) && !/基础上/.test(sentence)) {
      for (const ln of index.lines) if (ln.group === 'metro' && !String(ln.name).startsWith('佛山地铁') && (!ln.retireAt || ln.retireAt > Date.now())) linesSet.add(ln.name);
    }
    if (!linesSet.size && stations.length) {
      for (const st of stations) for (const ln of (index.stationMap.get(st) || [])) linesSet.add(ln);
    }
    const lines = Array.from(linesSet);
    if (effect === 'adjust') {
      if (!lines.length) continue;
      let dates = sentenceDates.length ? sentenceDates : lastDates;
      if (!dates.length) dates = docDates;
      if (!dates.length) continue;
      const tw = timeWindowFromText(sentence);
      const detail = sentence.length > 150 ? sentence.slice(0, 150) : sentence;
      const fullTitle = title + '：' + detail;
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
          for (const ln of lines) out.push({ lineName: ln, station: '', effect, start, end, source: url, title: fullTitle, confidence: 0.85 });
        }
      }
      continue;
    }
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

function jinaNewsUrl(url) {
  return 'https://r.jina.ai/' + String(url || '').replace(/^https?:\/\//, 'http://');
}

function jinaMarkdownToHtml(markdown) {
  const escapeText = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const raw = String(markdown || '');
  const tm = raw.match(/^Title:\s*(.+)$/m);
  let title = tm ? tm[1].trim() : '';
  title = title.replace(/\s*[-_|]\s*广州地铁[\s\S]*$/, '').trim() || title;
  const marker = 'Markdown Content:';
  const at = raw.indexOf(marker);
  let body = at >= 0 ? raw.slice(at + marker.length) : raw;
  body = body.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  body = body.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  body = body.replace(/\*\*/g, '');
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + escapeText(title) + '</title></head><body><div id="vsb_content">' + body + '</div></body></html>';
}

async function fetchNewsHtml(url, timeoutMs, cacheTtl) {
  const opts = {
    headers: NEWS_HEADERS,
    cf: { cacheTtl, cacheEverything: true },
  };
  let firstError = null;
  try {
    const res = await fetchWithTimeout(url, opts, timeoutMs);
    if (res.ok) return await res.text();
    firstError = new Error('公告列表 ' + res.status);
  } catch (err) {
    firstError = err;
  }
  try {
    const res = await fetchWithTimeout(jinaNewsUrl(url), {
      headers: Object.assign({}, NEWS_HEADERS),
      cf: { cacheTtl, cacheEverything: true },
    }, timeoutMs);
    if (res.ok) {
      const text = await res.text();
      if (/<html[\s>]/i.test(text) || /<body[\s>]/i.test(text) || /<a\s/i.test(text)) return text;
      return jinaMarkdownToHtml(text);
    }
    let detail = '';
    try { detail = String(await res.text()).replace(/\s+/g, ' ').slice(0, 160); } catch {}
    throw new Error('公告代理 ' + res.status + (detail ? ' ' + detail : ''));
  } catch (err) {
    const directMsg = String(firstError && firstError.message || firstError || '');
    const proxyMsg = String(err && err.message || err || '');
    throw new Error('直连 ' + directMsg + '；代理 ' + proxyMsg);
  }
}

async function fetchNoticeList(timeoutMs = 4000) {
  const html = await fetchNewsHtml(OFFICIAL_NEWS, timeoutMs, 120);
  const links = [];
  const re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = absUrl(m[1], OFFICIAL_NEWS);
    const title = stripHtml(m[2]);
    if (!href || !title || title.length < 6) continue;
    const isArticle = /\/ygwm\/xwzx\/gsxw\/\d{6}\/t\d{8}_\d+\.html/.test(href) ||
      /\/gywm\/xwzx\/gsxw\/\d{6}\//.test(href) || href.includes('/info/');
    if (!isArticle || !NOTICE_KEYWORDS.test(title)) continue;
    if (links.some((x) => x.href === href)) continue;
    links.push({ href, title });
    if (links.length >= 12) break;
  }
  return links;
}

async function fetchNoticeDetail(item, timeoutMs = 2500) {
  try {
    return await fetchNewsHtml(item.href, timeoutMs, 300);
  } catch { return null; }
}

async function aiExtract(env, index, text) {
  if (!env.DEEPSEEK_API_KEY) return { items: [], used: false };
  const names = index.stationNames.join('、');
  const system = '你是广州地铁公告解析器。只输出 JSON 对象，不要解释。' +
    '从公告中找出受影响的线路、车站、影响类型和起止时间。' +
    'effect 只能是 closed（停止对外服务）、skip（飞站/不停站通过）、suspended（全线中断）、adjust（行车间隔/加开短线/时刻表调整等运营调整）。' +
    'adjust 可以 station 为空；其余类型必须给出站名。' +
    '每一条都必须给出一条 quote：公告正文中能直接找到的原句，句子里要同时出现线路名、站名（adjust 可无站名）和影响类型。' +
    '找不到原句就不要输出。输出格式：{"items":[{"lineName":"APM","station":"海心沙","effect":"skip","start":"2026-12-04 18:00","end":"2026-12-14 23:59","quote":"公告原句","confidence":0.9}]}';
  const user = '站点字典：' + names + '\n公告正文：' + text.slice(0, 9000);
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
    const effect = ['closed', 'skip', 'suspended', 'adjust'].includes(x.effect) ? x.effect : '';
    if (!effect || !ln) continue;
    if (effect !== 'suspended' && effect !== 'adjust' && !index.stationMap.has(st)) continue;
    const start = Date.parse(String(x.start || '').replace(' ', 'T') + '+08:00');
    const end = Date.parse(String(x.end || '').replace(' ', 'T') + '+08:00');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const line = index.lineNames.includes(ln) ? ln : '';
    if (!line) continue;
    const quote = String(x.quote || '').trim();
    const norm = (s) => String(s).replace(/\s+/g, '');
    if (quote.length < 4 || !norm(text).includes(norm(quote))) continue;
    if (effect !== 'suspended' && effect !== 'adjust' && !quote.includes(st)) continue;
    const effectOk = effect === 'closed'
      ? /停止对外服务|暂停服务|关闭|封闭/.test(quote)
      : effect === 'skip' ? /飞站|不停站通过|越站|不停站/.test(quote)
      : effect === 'adjust' ? /行车间隔|压缩|加开|增开|短线|时刻表|增运力|延长|提前/.test(quote)
      : /中断|停运|暂停运营/.test(quote);
    if (!effectOk) continue;
    out.push({ lineName: line, station: effect === 'adjust' ? '' : st, effect, start, end, source: 'ai', title: 'AI 解析', quote, confidence: Math.min(0.6, Number(x.confidence) || 0.5) });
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
  const seen = new Set();
  return (Array.isArray(items) ? items : []).map((x) => ({
    lineName: String((x && x.lineName) || '').trim(),
    station: String((x && x.station) || '').trim(),
    effect: ['closed', 'skip', 'suspended', 'adjust'].includes(x && x.effect) ? x.effect : '',
    start: Number(x && x.start) || 0,
    end: Number(x && x.end) || 0,
    title: String((x && x.title) || '').trim(),
    source: String((x && x.source) || '').trim(),
    confidence: Number(x && x.confidence) || 0,
  })).filter((x) => {
    if (!x.lineName || !x.effect || !x.start || !x.end || x.end <= Date.now() - 6 * 3600 * 1000) return false;
    const key = [x.lineName, x.station, x.effect, x.start, x.end, x.title].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.start - b.start)
    .slice(0, 60);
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
    const text = links.map((x) => x.title).join('\n') + '\n' + details.filter(Boolean).map((h) => articleText(h)).join('\n');
    const ai = await aiExtract(env, index, text);
    aiUsed = ai.used;
    aiError = ai.error || '';
    items.push(...ai.items);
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
  if (p === '/api/auth/config') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return json(await authConfigResponse(env), 200, env);
  }
  if (p === '/api/auth/me') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return authMe(request, env);
  }
  if (p === '/api/auth/logout') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return authLogout(request, env);
  }
  if (p === '/api/auth/profile') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return profileUpdate(request, env);
  }
  if (p === '/api/events') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return eventsList(request, env);
  }
  if (p === '/api/events/restore') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return restoreEvent(request, env);
  }
  if (p === '/api/auth/register') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return registerLocal(request, env);
  }
  if (p === '/api/auth/login') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return loginLocal(request, env);
  }
  if (p === '/api/admin/pending') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return adminPending(request, env);
  }
  if (p === '/api/admin/approve' || p === '/api/admin/reject') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return adminReview(request, env, p === '/api/admin/approve');
  }
  if (p === '/api/auth/email/start') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return emailStart(request, env);
  }
  if (p === '/api/auth/email/verify') {
    if (request.method !== 'POST') return json({ ok: false, error: '方法不支持' }, 405, env);
    return emailVerify(request, env);
  }
  if (p === '/api/auth/google' || p === '/api/auth/qq' || p === '/api/auth/x' || p === '/api/auth/github') {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    return startOAuth(request, env, p.slice('/api/auth/'.length));
  }
  if (p.startsWith('/api/auth/callback/')) {
    if (request.method !== 'GET') return json({ ok: false, error: '方法不支持' }, 405, env);
    const provider = p.slice('/api/auth/callback/'.length);
    if (!['google', 'qq', 'x', 'github'].includes(provider)) return json({ ok: false, error: '不支持的登录方式' }, 404, env);
    return oauthCallback(request, env, provider);
  }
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
  getSessionUser,
  verifyTurnstile,
  postReports,
  aggregate,
  oauthCallback,
  startOAuth,
  exchangeGithub,
  emailStart,
  emailVerify,
  registerLocal,
  loginLocal,
  adminPending,
  adminReview,
  upsertUser,
  createSession,
  profileUpdate,
  eventsList,
  restoreEvent,
  publicEvent,
};
