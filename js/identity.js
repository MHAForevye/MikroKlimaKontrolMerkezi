/* FOREVYE ID application session for Mikro-Klima.
   OAuth uses one-time authorization code + PKCE. Only a rotating refresh token is persisted. */
(function () {
  'use strict';
  var APP = 'mikro-klima';
  var REDIRECT = 'https://mikroklimakontrolmerkezi.forevye.workers.dev/';
  var ID_FALLBACK = 'https://mhaforevye.github.io/forevye-id/';
  var KEY = 'mk_forevye_id_refresh_v1', META = 'mk_forevye_id_profile_v1', PENDING = 'mk_forevye_id_pkce_v1';
  var accessToken = '', refreshToken = '', profile = null, idUrl = ID_FALLBACK;
  function read(key) { try { return localStorage.getItem(key) || ''; } catch (_) { return ''; } }
  function save(key, value) { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch (_) {} }
  function b64url(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
  function randomToken(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }
  async function digest(value) { return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))); }
  function show(message, linked) {
    var s = document.getElementById('idAccountStatus'), login = document.getElementById('btnIdLogin'), logout = document.getElementById('btnIdLogout');
    if (s) s.textContent = message;
    if (login) login.hidden = !!linked;
    if (logout) logout.hidden = !linked;
  }
  async function request(path, body, method, bearer) {
    var headers = { 'content-type': 'application/json' };
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    var r = await fetch(path, { method: method || 'POST', headers: headers, body: method === 'GET' ? undefined : JSON.stringify(body || {}), cache: 'no-store' });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(d.message || d.err || d.error && d.error.message || 'FOREVYE ID isteği başarısız.');
    return d;
  }
  function remember(rt, p) {
    refreshToken = String(rt || ''); save(KEY, refreshToken);
    if (p) { profile = p; save(META, JSON.stringify(p)); }
    else if (!refreshToken) { profile = null; save(META, ''); }
  }
  async function refresh() {
    if (!refreshToken) throw new Error('FOREVYE ID oturumu bulunamadı.');
    var d = await request('/identity/app/refresh', { refreshToken: refreshToken });
    accessToken = d.accessToken || ''; remember(d.refreshToken || '', profile);
    if (!accessToken || !refreshToken) throw new Error('FOREVYE ID oturumu yenilenemedi.');
    return true;
  }
  async function callback() {
    var q = new URLSearchParams(location.search || ''), code = q.get('code'), state = q.get('state');
    if (!code && !state) return false;
    var pending = null; try { pending = JSON.parse(sessionStorage.getItem(PENDING) || 'null'); } catch (_) {}
    history.replaceState(null, '', REDIRECT);
    if (!pending || !code || state !== pending.state) { save(PENDING, ''); throw new Error('FOREVYE ID dönüş doğrulaması başarısız.'); }
    var d = await request('/identity/token/exchange', { code: code, verifier: pending.verifier, app: APP, redirect: REDIRECT, tokens: true });
    try { sessionStorage.removeItem(PENDING); } catch (_) {}
    accessToken = d.accessToken || '';
    remember(d.refreshToken || '', d.user || null);
    if (!accessToken || !refreshToken) throw new Error('FOREVYE ID uygulama oturumu vermedi.');
    return true;
  }
  async function init() {
    try { var cfg = await request('/identity/client-config', null, 'GET'); if (cfg.idUrl) idUrl = cfg.idUrl; } catch (_) {}
    refreshToken = read(KEY); try { profile = JSON.parse(read(META) || 'null'); } catch (_) { profile = null; }
    try { if (await callback()) { show('FOREVYE ID bağlı' + (profile && profile.email ? ': ' + profile.email : '') + '.', true); return true; } } catch (e) { show(e.message, false); return false; }
    if (refreshToken) {
      try { await refresh(); show('FOREVYE ID bağlı' + (profile && profile.email ? ': ' + profile.email : '') + '.', true); return true; }
      catch (e) { accessToken = ''; remember('', null); show('FOREVYE ID oturumu sona erdi. Yeniden giriş yap.', false); return false; }
    }
    show('FOREVYE ID bağlantısı henüz kurulmadı.', false); return false;
  }
  async function login() {
    var verifier = randomToken(48), state = randomToken(24), challenge = await digest(verifier);
    try { sessionStorage.setItem(PENDING, JSON.stringify({ verifier: verifier, state: state })); }
    catch (_) { throw new Error('Güvenli giriş oturumu başlatılamadı.'); }
    var q = new URLSearchParams({ app: APP, redirect: REDIRECT, state: state, challenge: challenge });
    location.href = idUrl.replace(/\/?$/, '/') + '#/baglan?' + q.toString();
  }
  async function logout() {
    if (refreshToken) { try { await request('/identity/app/revoke', { refreshToken: refreshToken }); } catch (_) {} }
    accessToken = ''; remember('', null); show('FOREVYE ID bağlantısı kesildi.', false);
  }
  document.getElementById('btnIdLogin') && document.getElementById('btnIdLogin').addEventListener('click', function () {
    var b = this; b.disabled = true; login().catch(function (e) { show(e.message, false); b.disabled = false; });
  });
  document.getElementById('btnIdLogout') && document.getElementById('btnIdLogout').addEventListener('click', function () {
    var b = this; b.disabled = true; logout().catch(function (e) { show(e.message, true); }).finally(function () { b.disabled = false; });
  });
  window.MKID = {
    init: init,
    ready: null,
    login: login,
    logout: logout,
    refresh: refresh,
    accessToken: function () { return accessToken; },
    profile: function () { return profile; },
    isAuthenticated: function () { return !!accessToken; }
  };
  // Mikro-Klima cüzdanı, ilk Banka isteğinden önce ID refresh/exchange işleminin
  // bitmesini bekler. Uzun açık sekmelerde 401 alırsa aynı refresh fonksiyonu
  // kontrollü biçimde bir kez daha kullanılabilir.
  window.MKID.ready = init();
})();
