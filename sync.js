/* 共享校正客户端：只负责和 Cloudflare Pages 的 /api 通信。
   页面在没配置 GZ_SYNC.url 时完全走本机逻辑。
   写操作（校正/删班）需要登录；GitHub Pages 备用站跨域只读。 */
(function () {
  'use strict';
  const cfg = Object.assign({ url: '', pollMs: 30000 }, (typeof window !== 'undefined' && window.GZ_SYNC) || {});
  const base = String(cfg.url || '').trim().replace(/\/+$/, '');
  const enabled = /^https?:\/\//i.test(base);
  const CLIENT_KEY = 'gzmetro.client.v1';

  function sameOrigin() {
    try {
      if (typeof location === 'undefined') return false;
      return new URL(base, location.href).origin === location.origin;
    } catch { return false; }
  }
  const same = sameOrigin();

  function readClientId() {
    try {
      if (typeof localStorage === 'undefined') return '';
      let v = localStorage.getItem(CLIENT_KEY);
      if (v) return v;
      v = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(CLIENT_KEY, v);
      return v;
    } catch { return ''; }
  }

  const clientId = readClientId();

  function syncError(message, status, code) {
    const e = new Error(message);
    e.status = status || 0;
    e.code = code || '';
    return e;
  }

  async function request(path, init) {
    if (!enabled) throw syncError('未配置共享服务');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const opts = Object.assign({ cache: 'no-store', signal: ctrl.signal, credentials: 'include' }, init || {});
    opts.headers = Object.assign({ Accept: 'application/json' }, (init && init.headers) || {});
    try {
      const res = await fetch(base + path, opts);
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch {}
      if (!res.ok || !data || data.ok === false) {
        throw syncError((data && data.error) || ('共享服务 HTTP ' + res.status), res.status, data && data.code);
      }
      return data;
    } catch (e) {
      if (e && e.name === 'AbortError') throw syncError('共享服务连接超时', 0, 'TIMEOUT');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  function get(lineId, dirTo, date) {
    const q = new URLSearchParams({ line: String(lineId), dir: String(dirTo), date: String(date) });
    return request('/reports?' + q.toString());
  }

  function post(payload) {
    return request('/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ clientId }, payload || {})),
    });
  }

  function health() { return request('/health'); }
  function authConfig() { return request('/auth/config'); }
  function me() { return request('/auth/me'); }
  function logout() { return request('/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); }
  function emailStart(email, turnstileToken) {
    return request('/auth/email/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: String(email || '').trim(), turnstileToken: String(turnstileToken || '') }),
    });
  }
  function emailVerify(email, code) {
    return request('/auth/email/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: String(email || '').trim(), code: String(code || '').trim() }),
    });
  }
  function register(payload) {
    return request('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }
  function login(username, password, turnstileToken) {
    return request('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: String(username || '').trim(), password: String(password || ''), turnstileToken: String(turnstileToken || '') }),
    });
  }
  function profile(payload) {
    return request('/auth/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ clientId }, payload || {})),
    });
  }
  function events(params) {
    const q = new URLSearchParams();
    const p = params || {};
    if (p.line) q.set('line', String(p.line));
    if (p.action) q.set('action', String(p.action));
    if (p.before) q.set('before', String(p.before));
    if (p.limit) q.set('limit', String(p.limit));
    const qs = q.toString();
    return request('/events' + (qs ? '?' + qs : ''));
  }
  function restore(eventId, turnstileToken) {
    return request('/events/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: Number(eventId), turnstileToken: String(turnstileToken || ''), clientId }),
    });
  }
  function loginUrl(provider) {
    if (!enabled) return '';
    const safe = String(provider || '').toLowerCase();
    if (!/^[a-z]+$/.test(safe)) return '';
    return base + '/auth/' + safe + '?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
  }

  window.GZSync = {
    enabled, base, clientId, sameOrigin: same, canWriteOrigin: same,
    get, post, health, authConfig, me, logout, emailStart, emailVerify, loginUrl,
    register, login, profile, events, restore,
    adminEmail: String(cfg.adminEmail || '').trim(),
    pollMs: Number(cfg.pollMs) || 30000,
  };
})();
