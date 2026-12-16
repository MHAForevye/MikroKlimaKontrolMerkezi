import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac, createHash, randomBytes } from 'node:crypto';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch (e) {}
const skip = DatabaseSync ? false : 'node:sqlite yok (Node 22.5+ gerekir)';

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('schema.sql', 'utf8'));
  const D1 = {
    prepare(sql) {
      let args = [];
      const st = {
        bind(...a) { args = a; return st; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; }
      };
      return st;
    },
    async batch(sts) { const out = []; for (const s of sts) out.push(await s.run()); return out; }
  };
  return { DB: D1, ADMIN_TOKEN: 'x'.repeat(24), NEXUS_SECRET: 'n'.repeat(32), __mail: [], MARKET_ORIGIN: 'https://pass.example', ID_ORIGIN: 'https://id.example', db };
}
async function setup() {
  const mod = await import('../worker/index.js'), env = makeEnv();
  let n = 0;
  const raw = (method, path, body, headers = {}) => mod.default.fetch(new Request('https://t' + path, { method, headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '9.9.9.' + (headers.__ip || 1), ...headers }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }), env);
  const call = async (path, body = {}, headers = {}, method = 'POST') => { const r = await raw(method, path, method === 'GET' ? undefined : body, headers); return { s: r.status, j: await r.json().catch(() => null) }; };
  const user = async (bal = 30) => {
    const a = await call('/api/init', {}, { __ip: ++n });
    const h = { Authorization: 'Bearer ' + a.j.id + '.' + a.j.token };
    if (bal > 30) await call('/api/admin/add', { to: a.j.id, n: bal - 30 }, { 'X-MK-Admin': 'x'.repeat(24) });
    return { id: a.j.id, h };
  };
  return { env, call, raw, user };
}

/* ===== Nexus Pass ===== */
test('npass: ürün listesi, yetersiz bakiye, başarılı alım, aynı anahtar tekrar, zaten aktif', { skip }, async () => {
  const { call, user } = await setup(); const u = await user(1000);
  const pl = await call('/api/npass/products'); assert.equal(pl.s, 200); assert.ok(pl.j.products.length >= 4); assert.ok(!pl.j.products.some(p => p.status === 'off'));
  assert.equal((await call('/api/npass/me')).s, 401);
  const poor = await user(30);
  const no = await call('/api/npass/purchase', { pid: 'p2', idem: 'idem-poor-0001' }, poor.h);
  assert.equal(no.j.ok, false); assert.equal(no.j.code, 'insufficient'); assert.equal(no.j.missing, 870);
  assert.equal((await call('/api/npass/me', {}, poor.h)).j.balance, 30, 'bakiye değişmedi');
  const ok = await call('/api/npass/purchase', { pid: 'p2', idem: 'idem-good-0001', price: 1 }, u.h);   // istemci fiyatı yok sayılır
  assert.equal(ok.j.ok, true); assert.equal(ok.j.purchase.price, 900); assert.equal(ok.j.entitlement.status, 'active');
  const me = await call('/api/npass/me', {}, u.h); assert.equal(me.j.balance, 100); assert.equal(me.j.entitlements.length, 1); assert.equal(me.j.entitlements[0].product.id, 'p2');
  const rep = await call('/api/npass/purchase', { pid: 'p2', idem: 'idem-good-0001' }, u.h);
  assert.equal(rep.j.repeat, true); assert.equal((await call('/api/npass/me', {}, u.h)).j.balance, 100, 'çift tahsilat yok');
  const act = await call('/api/npass/purchase', { pid: 'p2', idem: 'idem-good-0002' }, u.h); assert.equal(act.j.code, 'already_active');
  assert.equal((await call('/api/npass/purchase', { pid: 'p5', idem: 'idem-good-0003' }, u.h)).j.code, 'unavailable');
  const h = await call('/api/npass/purchases', { page: 0 }, u.h); assert.equal(h.j.items[0].status, 'failed'); assert.ok(h.j.items.some(x => x.status === 'success'));
});

/* ===== Nexus bankası: hediye kartı ===== */
const sign = (secret, ts, raw) => createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
function installFakeBank(env) {
  env.NEXUS_BANK_API_URL = 'https://bank.test';
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== env.NEXUS_BANK_API_URL) return original(input, init);
    const raw = String(init.body || '{}'), ts = init.headers?.['x-nx-timestamp'];
    assert.equal(init.headers?.['x-nx-signature'], sign(env.NEXUS_SECRET, ts, raw), 'test bank request HMAC signature');
    const path = url.pathname;
    if (path === '/api/ext/crystal/account') return new Response(JSON.stringify({ ok: true, linked: true, qty: 1000000000, crystals: 100000 }), { status: 200 });
    if (path === '/api/ext/crystal/deposit') return new Response(JSON.stringify({ ok: true, credited: true, balanceQty: 1000000000, crystals: 100000 }), { status: 200 });
    if (path === '/api/ext/crystal/spend') return new Response(JSON.stringify({ ok: true, spent: true, balanceQty: 1000000000, crystals: 100000 }), { status: 200 });
    throw new Error('Unexpected test bank path: ' + path);
  };
  return () => { globalThis.fetch = original; };
}
test('ext hediye kartı: imza zorunlu; kart bozdurulur; aynı kullanıcı tekrarı aynı sonucu verir; başkası kullanamaz', { skip }, async () => {
  const { env, call, raw, user } = await setup(); const a = await user(500);
  const c = (await call('/api/card/create', { n: 200, tpl: 1 }, a.h)).j.card;
  const code = c.no + ' ' + c.cvv + ' ' + c.ex;
  const ext = async (obj, o = {}) => { const body = JSON.stringify(obj), ts = String(o.ts || Date.now()); const r = await raw('POST', '/api/ext/giftcard/redeem', body, { 'x-nx-timestamp': ts, 'x-nx-signature': o.sig || sign(env.NEXUS_SECRET, ts, body) }); return { s: r.status, j: await r.json() }; };
  assert.equal((await raw('GET', '/api/ext/giftcard/health')).status, 200);
  assert.equal((await ext({ user_id: 'nx_user_1', code }, { sig: 'a'.repeat(64) })).s, 401, 'yanlış imza');
  assert.equal((await ext({ user_id: 'nx_user_1', code }, { ts: Date.now() - 3600e3 })).s, 401, 'eski zaman damgası');
  assert.equal((await ext({ user_id: 'nx_user_1', code: c.no + ' 000 ' + c.ex })).j.error, 'invalid');
  const r1 = await ext({ user_id: 'nx_user_1', code }); assert.equal(r1.s, 200); assert.equal(r1.j.amount, 200); assert.equal(r1.j.reference, 'mkgc:' + c.no);
  const r2 = await ext({ user_id: 'nx_user_1', code }); assert.equal(r2.s, 200); assert.equal(r2.j.reference, r1.j.reference);
  const r3 = await ext({ user_id: 'nx_user_2', code }); assert.equal(r3.s, 400); assert.equal(r3.j.error, 'used');
  const b = await user(30); assert.equal((await call('/api/card/redeem', { no: c.no, cvv: c.cvv, ex: c.ex }, b.h)).s, 400, 'Mikro-Klima tarafında da kullanılmış');
});
test('ext hediye kartı: NEXUS_SECRET yoksa kapalıdır', { skip }, async () => {
  const { env, raw } = await setup(); delete env.NEXUS_SECRET;
  assert.equal((await raw('POST', '/api/ext/giftcard/redeem', '{}', { 'x-nx-timestamp': String(Date.now()), 'x-nx-signature': 'a' })).status, 503);
});

/* ===== FOREVYE ID ===== */
function b32dec(s) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const ch of s) bits += A.indexOf(ch).toString(2).padStart(5, '0'); const o = []; for (let i = 0; i + 8 <= bits.length; i += 8) o.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(o); }
const totp = secret => { const m = Buffer.alloc(8); m.writeUInt32BE(Math.floor(Date.now() / 30000), 4); const h = createHmac('sha1', b32dec(secret)).update(m).digest(), o = h[19] & 15; return String(((h.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, '0'); };
const lastCode = env => /(\d{6})/.exec(env.__mail[env.__mail.length - 1].text)[1];

test('id: kayıt → e-posta kodu → giriş → profil, kullanıcı adı kuralları', { skip }, async () => {
  const { env, call } = await setup();
  assert.equal((await call('/identity/register', { email: 'a@b.co', password: 'kısa' })).j.code, 'VALIDATION');
  const r = await call('/identity/register', { email: 'A@B.co', password: 'Parola12345' }); assert.equal(r.s, 200); assert.equal(r.j.verificationRequired, true);
  assert.equal((await call('/identity/register', { email: 'a@b.co', password: 'Parola12345' })).j.code, 'EMAIL_TAKEN');
  assert.equal((await call('/identity/login', { email: 'a@b.co', password: 'Parola12345' })).j.code, 'EMAIL_NOT_VERIFIED');
  assert.equal((await call('/identity/email/verify', { email: 'a@b.co', code: '000000' })).j.code, 'CODE_INVALID');
  assert.equal((await call('/identity/email/verify', { email: 'a@b.co', code: lastCode(env) })).s, 200);
  assert.equal((await call('/identity/login', { email: 'a@b.co', password: 'yanlis12345' })).j.code, 'BAD_CREDENTIALS');
  const l = await call('/identity/login', { email: 'a@b.co', password: 'Parola12345' }); assert.ok(l.j.accessToken && l.j.refreshToken);
  const H = { Authorization: 'Bearer ' + l.j.accessToken };
  const p = await call('/identity/profile', undefined, H, 'GET'); assert.equal(p.s, 200); assert.equal(p.j.email, 'a@b.co'); assert.equal(p.j.username, null);
  assert.equal((await call('/identity/profile', undefined, {}, 'GET')).s, 401);
  assert.equal((await call('/identity/username', { username: 'kucuk' }, H, 'PATCH')).j.code, 'VALIDATION');
  const u1 = await call('/identity/username', { username: '#ABCD1234' }, H, 'PATCH'); assert.equal(u1.j.username, '#ABCD1234'); assert.equal(u1.j.usernameChangesLeftInWindow, 2);
  assert.equal((await call('/identity/username', { username: '#ABCD1235' }, H, 'PATCH')).s, 200);
  assert.equal((await call('/identity/username', { username: '#ABCD1236' }, H, 'PATCH')).s, 200);
  const u4 = await call('/identity/username', { username: '#ABCD1237' }, H, 'PATCH'); assert.equal(u4.s, 429); assert.equal(u4.j.code, 'COOLDOWN');
  const apps = await call('/identity/apps', undefined, H, 'GET'); assert.ok(apps.j.some(a => a.id === 'nexus-pass' && a.connected));
  assert.equal((await call('/identity/apps/nexus-pass', { displayName: 'Ali' }, H, 'PATCH')).s, 200);
  assert.equal((await call('/identity/apps/nexus-pass', {}, H, 'DELETE')).s, 200);
  assert.equal((await call('/identity/apps', undefined, H, 'GET')).j.find(a => a.id === 'nexus-pass').connected, false);
  assert.ok((await call('/identity/security-events', undefined, H, 'GET')).j.length >= 3);
});
test('id: yenileme jetonu, oturumlar, çıkış, parola sıfırlama tüm oturumları kapatır', { skip }, async () => {
  const { env, call } = await setup();
  await call('/identity/register', { email: 'c@d.co', password: 'Parola12345' }); await call('/identity/email/verify', { email: 'c@d.co', code: lastCode(env) });
  const l = await call('/identity/login', { email: 'c@d.co', password: 'Parola12345' }), H = { Authorization: 'Bearer ' + l.j.accessToken };
  const rf = await call('/identity/token/refresh', { refreshToken: l.j.refreshToken }); assert.ok(rf.j.accessToken && rf.j.accessToken !== l.j.accessToken);
  assert.equal((await call('/identity/profile', undefined, H, 'GET')).s, 401, 'eski erişim jetonu geçersiz');
  assert.equal((await call('/identity/token/refresh', { refreshToken: l.j.refreshToken })).s, 401, 'eski yenileme jetonu geçersiz');
  const H2 = { Authorization: 'Bearer ' + rf.j.accessToken };
  const ss = await call('/identity/sessions', undefined, H2, 'GET'); assert.equal(ss.j.length, 1); assert.equal(ss.j[0].current, true);
  await call('/identity/password/forgot', { email: 'c@d.co' });
  assert.equal((await call('/identity/password/reset', { email: 'c@d.co', code: lastCode(env), password: 'YeniParola99' })).s, 200);
  assert.equal((await call('/identity/profile', undefined, H2, 'GET')).s, 401, 'sıfırlama oturumları kapattı');
  assert.equal((await call('/identity/login', { email: 'c@d.co', password: 'YeniParola99' })).s, 200);
  assert.equal((await call('/identity/password/forgot', { email: 'yok@yok.co' })).s, 200, 'hesap var/yok sızmaz');
});
test('id: TOTP 2FA kurulum ve iki adımlı giriş; fotoğraf yükleme/24 saat kuralı; hesap silme', { skip }, async () => {
  const { env, call, raw } = await setup();
  await call('/identity/register', { email: 'e@f.co', password: 'Parola12345' }); await call('/identity/email/verify', { email: 'e@f.co', code: lastCode(env) });
  const l = await call('/identity/login', { email: 'e@f.co', password: 'Parola12345' }), H = { Authorization: 'Bearer ' + l.j.accessToken };
  assert.equal((await call('/identity/2fa/enable', { method: 'totp', password: 'yanlis' }, H)).s, 401);
  const st = await call('/identity/2fa/enable', { method: 'totp', password: 'Parola12345' }, H); assert.match(st.j.uri, /^otpauth:\/\/totp\//);
  assert.equal((await call('/identity/2fa/enable', { code: '123456' }, H)).j.code, 'CODE_INVALID');
  const enabled = await call('/identity/2fa/enable', { code: totp(st.j.secret) }, H); assert.equal(enabled.j.twoFactor.method, 'totp'); assert.equal(enabled.j.recoveryCodes.length, 10);
  const c1 = await call('/identity/login', { email: 'e@f.co', password: 'Parola12345' }); assert.equal(c1.j.twoFactorRequired, true); assert.ok(!c1.j.accessToken);
  assert.equal((await call('/identity/login', { email: 'e@f.co', challengeId: c1.j.challengeId, code: '000000' })).j.code, 'CODE_INVALID');
  const c2 = await call('/identity/login', { email: 'e@f.co', challengeId: c1.j.challengeId, code: totp(st.j.secret) }); assert.ok(c2.j.accessToken);
  // fotoğraf: 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const up = async (bytes, name) => { const fd = new FormData(); fd.append('photo', new Blob([bytes]), name); return env_fetch('POST', '/identity/profile/photo', fd, H); };
  const mod = await import('../worker/index.js');
  const env_fetch = async (m, p, body, h) => { const r = await mod.default.fetch(new Request('https://t' + p, { method: m, headers: { 'CF-Connecting-IP': '1.1.1.1', ...h }, body }), env); return { s: r.status, r }; };
  assert.equal((await up(Buffer.from('GIF89a-not-allowed'), 'x.gif')).s, 400, 'imza kontrolü');
  const ok = await up(png, 'profil.webp'); assert.equal(ok.s, 200); const pj = await ok.r.json(); assert.match(pj.photo, /\/identity\/photo\/usr_/);
  assert.equal((await up(png, 'profil.png')).s, 429, '24 saat kuralı');
  const img = await raw('GET', pj.photo.replace('https://t', '')); assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal((await call('/identity/account', { password: 'yanlis' }, H, 'DELETE')).s, 401);
  assert.equal((await call('/identity/account', { password: 'Parola12345' }, H, 'DELETE')).s, 200);
  assert.equal((await call('/identity/login', { email: 'e@f.co', password: 'Parola12345' })).j.code, 'BAD_CREDENTIALS');
});
test('id: CORS yalnızca ID_ORIGIN/MARKET_ORIGIN adreslerine; e-posta servisi yoksa kayıt kapalı', { skip }, async () => {
  const { env, raw } = await setup();
  const ok = await raw('OPTIONS', '/identity/login', undefined, { Origin: 'https://id.example' }); assert.equal(ok.status, 204); assert.equal(ok.headers.get('access-control-allow-origin'), 'https://id.example');
  assert.equal((await raw('OPTIONS', '/identity/login', undefined, { Origin: 'https://kotu.example' })).status, 403);
  delete env.__mail;
  const r = await raw('POST', '/identity/register', { email: 'z@z.co', password: 'Parola12345' }); assert.equal(r.status, 503); assert.equal((await r.json()).code, 'MAIL_UNAVAILABLE');
});


/* ===== FOREVYE ID -> Nexus Pass otomatik üyelik ve isteğe bağlı paylaşım ===== */
async function passAppSession(env, call, email = 'pass-id@example.com') {
  await call('/identity/register', { email, password: 'PassIdParola123' });
  await call('/identity/email/verify', { email, code: lastCode(env) });
  const login = await call('/identity/login', { email, password: 'PassIdParola123' });
  assert.ok(login.j.accessToken, 'FOREVYE ID oturumu açıldı');
  const H = { Authorization: 'Bearer ' + login.j.accessToken };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'https://mhaforevye.github.io/nexus-pass/';
  const auth = await call('/identity/authorize', {
    app: 'nexus-pass', redirect, state: 'pass-state-123456', challenge
  }, H);
  assert.equal(auth.s, 200, JSON.stringify(auth.j));
  const code = new URL(auth.j.redirect).searchParams.get('code');
  const exchange = await call('/identity/token/exchange', {
    code, verifier, app: 'nexus-pass', redirect, tokens: true
  });
  assert.equal(exchange.s, 200, JSON.stringify(exchange.j));
  return { uid: login.j.user?.userId || (await call('/identity/profile', {}, H, 'GET')).j.userId,
    H: { Authorization: 'Bearer ' + exchange.j.accessToken }, email };
}

test('Nexus Pass ID: satın alma üyeliği doğrudan ID hesabına tanımlar; paylaşım kodu yalnızca istenince üretilir', { skip }, async (t) => {
  const { env, call } = await setup();
  t.after(installFakeBank(env));
  const id = await passAppSession(env, call);
  const sync = await call('/api/npass/id/sync', {}, id.H);
  assert.equal(sync.s, 200, JSON.stringify(sync.j));
  const link = env.db.prepare('SELECT site_id FROM np_links WHERE uid=?').get(id.uid);
  assert.ok(link?.site_id, 'ID kullanıcısı için sunucu tarafında kristal cüzdanı açıldı');
  env.db.prepare('UPDATE users SET bal=1000 WHERE id=?').run(link.site_id);

  const catalog = await call('/api/npass/id/subscriptions/catalog', {}, id.H);
  const product = catalog.j.products.find(x => x.id === 'mantar-pro');
  assert.ok(product);
  const buy = await call('/api/npass/id/subscriptions/purchase', {
    product_id: product.id, periods: 1, idem: 'id-pass-buy-123456789'
  }, id.H);
  assert.equal(buy.s, 201, JSON.stringify(buy.j));
  const owned = await call('/api/npass/id/subscriptions/state', {}, id.H);
  const sub = owned.j.subscriptions.find(x => x.product_id === product.id && x.active);
  assert.ok(sub, 'üyelik ID hesabında aktif');
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM passes WHERE uid=?').get(link.site_id).n, 0,
    'satın alma anında paylaşım kodu zorunlu üretilmedi');

  const share = await call('/api/npass/id/subscriptions/share-code', { product_id: product.id }, id.H);
  assert.equal(share.s, 200, JSON.stringify(share.j));
  assert.match(share.j.code, /^[A-Z2-9]{13}$/);
  assert.equal(share.j.maxDevices, 2);
  const same = await call('/api/npass/id/subscriptions/share-code', { product_id: product.id }, id.H);
  assert.equal(same.j.code, share.j.code, 'aynı üyelik için kod tekrar üretmek yerine aynı kodu verir');

  const redeem = async (device) => call('/api/mantarpano/redeem', {
    code: share.j.code, app: 'mantarpano', device, v: 1
  });
  const first = await redeem('id-device-0001');
  assert.equal(first.s, 200);
  const second = await redeem('id-device-0002');
  assert.equal(second.s, 200);
  const third = await redeem('id-device-0003');
  assert.equal(third.s, 409, 'üçüncü cihaz mevcut 2 cihaz sınırını aşamaz');
});

test('Nexus Pass ID: eski satın alınmış Mantar kodu ID üyeliğine taşınır ve aynı kod paylaşılabilir kalır', { skip }, async (t) => {
  const { env, call } = await setup();
  t.after(installFakeBank(env));
  const old = await call('/api/init');
  await call('/api/admin/add', { to: old.j.id, n: 1000 }, { 'X-MK-Admin': 'x'.repeat(24) });
  const bought = await call('/api/pass/buy', { tier: 'pro' }, { Authorization: 'Bearer ' + old.j.id + '.' + old.j.token });
  assert.equal(bought.s, 200);
  const oldCode = bought.j.pass.c;

  const id = await passAppSession(env, call, 'legacy-pass-id@example.com');
  const sync = await call('/api/npass/id/sync', { hesap: old.j.id + '.' + old.j.token }, id.H);
  assert.equal(sync.s, 200, JSON.stringify(sync.j));
  const subs = await call('/api/npass/id/subscriptions/state', {}, id.H);
  const sub = subs.j.subscriptions.find(x => x.product_id === 'mantar-pro' && x.active);
  assert.ok(sub, 'eski kod satın alımı yeni üyelik kaydına taşındı');
  const share = await call('/api/npass/id/subscriptions/share-code', { product_id: 'mantar-pro' }, id.H);
  assert.equal(share.s, 200);
  assert.equal(share.j.code, oldCode, 'eski satın alım kodu korunur, yenisi gereksiz üretilmez');
});


test('Nexus Pass eski kristal aktarım endpointi kapalıdır; Nexus Bank tek bakiye kaynağıdır', { skip }, async (t) => {
  const { env, call } = await setup();
  t.after(installFakeBank(env));
  const id = await passAppSession(env, call, 'crystal-transfer-legacy@example.com');
  const state = await call('/api/npass/id/crystal/state', {}, id.H);
  assert.notEqual(state.s, 401, 'doğrulanmış ID oturumu kristal durumunu okuyabilir');
  const transfer = await call('/api/npass/id/crystal/transfer', { crystals: 12, idem: 'legacy-transfer-12345' }, id.H);
  assert.equal(transfer.s, 410);
  assert.equal(transfer.j.code, 'bank_is_source');
});

test('Nexus Pass ID köprüsü: Klima Worker imzalı olarak banka API uçlarına aktarır', { skip }, async () => {
  const { env, call } = await setup();
  env.NEXUS_BANK_API_URL = 'https://bank.example';
  const id = await passAppSession(env, call, 'pass-bridge@example.com');
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    const raw = String(init.body || ''), ts = init.headers['x-nx-timestamp'];
    assert.equal(target.origin, 'https://bank.example');
    assert.match(ts, /^\d{10,16}$/);
    assert.equal(init.headers['x-nx-signature'], sign(env.NEXUS_SECRET, ts, raw), 'HMAC imzası doğru');
    const body = JSON.parse(raw);
    assert.equal(body.id_user_id, id.uid, 'kimlik tarayıcıdan değil doğrulanmış ID oturumundan geldi');
    assert.equal(body.email, id.email);
    assert.equal(body.email_verified, true);
    assert.equal(body.user_id, undefined);
    seen.push({ path: target.pathname, body });
    return new Response(JSON.stringify(target.pathname.endsWith('/catalog')
      ? { ok: true, products: [{ id: 'p1', price: 150 }] }
      : { ok: true, purchase: { id: 'buy_1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const catalog = await call('/api/npass/id/pass/catalog', { id_user_id: 'usr_0000000000000000' }, id.H);
    assert.equal(catalog.s, 200);
    assert.equal(catalog.j.products[0].id, 'p1');
    const purchase = await call('/api/npass/id/pass/purchase', { pid: 'p1', idem: 'pass-bridge-123456', email: 'spoof@example.com' }, id.H);
    assert.equal(purchase.s, 200);
    assert.equal(purchase.j.purchase.id, 'buy_1');
    assert.deepEqual(seen.map(x => x.path), ['/api/ext/pass/catalog', '/api/ext/pass/purchase']);
    assert.equal(seen[1].body.pid, 'p1');
    assert.equal(seen[1].body.email, id.email, 'istek gövdesindeki sahte e-posta kimliği ezemez');
  } finally { globalThis.fetch = originalFetch; }
});

/* ===== FOREVYE ID -> Mikro-Klima ortak CRS cüzdanı ===== */
async function climateAppSession(env, call, email = 'climate-id@example.com') {
  await call('/identity/register', { email, password: 'ClimateIdParola123' });
  await call('/identity/email/verify', { email, code: lastCode(env) });
  const login = await call('/identity/login', { email, password: 'ClimateIdParola123' });
  assert.ok(login.j.accessToken, 'FOREVYE ID oturumu açıldı');
  const H = { Authorization: 'Bearer ' + login.j.accessToken };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'https://mikroklimakontrolmerkezi.forevye.workers.dev/';
  const auth = await call('/identity/authorize', {
    app: 'mikro-klima', redirect, state: 'climate-state-123456', challenge
  }, H);
  assert.equal(auth.s, 200, JSON.stringify(auth.j));
  const code = new URL(auth.j.redirect).searchParams.get('code');
  const exchange = await call('/identity/token/exchange', {
    code, verifier, app: 'mikro-klima', redirect, tokens: true
  });
  assert.equal(exchange.s, 200, JSON.stringify(exchange.j));
  const profile = await call('/identity/profile', {}, H, 'GET');
  return { uid: profile.j.userId, H: { Authorization: 'Bearer ' + exchange.j.accessToken }, email };
}

test('Mikro-Klima ID CRS: eski bakiye tek sefer Banka’ya taşınır, günlük tekrar ödemez, paket Banka’dan düşer', { skip }, async () => {
  const { env, call } = await setup();
  const old = await call('/api/init');
  assert.equal(old.s, 200);
  await call('/api/admin/add', { to: old.j.id, n: 470 }, { 'X-MK-Admin': 'x'.repeat(24) });
  const legacy = await call('/api/sync', {}, { Authorization: 'Bearer ' + old.j.id + '.' + old.j.token });
  assert.equal(legacy.s, 200);
  const oldBalance = legacy.j.s.bal;

  const id = await climateAppSession(env, call);
  env.NEXUS_BANK_API_URL = 'https://bank.test';
  env.NEXUS_SECRET = 'shared-climate-bank-secret-for-tests';
  const nativeFetch = globalThis.fetch;
  const holdings = new Map(), deposits = new Map(), rewards = new Map(), spends = new Map();
  let depositCalls = 0, rewardCalls = 0, spendCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const raw = String(init.body || '{}'), ts = init.headers['x-nx-timestamp'];
    assert.equal(url.origin, 'https://bank.test');
    assert.equal(init.headers['x-nx-signature'], createHmac('sha256', env.NEXUS_SECRET).update(ts + '.' + raw).digest('hex'), 'Banka çağrısı HMAC ile imzalı');
    const body = JSON.parse(raw), uid = body.id_user_id;
    assert.equal(body.email_verified, true);
    let row;
    if (url.pathname === '/api/ext/crystal/deposit') {
      depositCalls++;
      assert.ok(!deposits.has(body.ref) || deposits.get(body.ref).qty === body.qty, 'aynı ref farklı miktarla kullanılamaz');
      if (!deposits.has(body.ref)) deposits.set(body.ref, { uid, qty: body.qty, source: body.source });
      holdings.set(uid, (holdings.get(uid) || 0) + (deposits.get(body.ref).qty && !deposits.get(body.ref).applied ? deposits.get(body.ref).qty : 0));
      deposits.get(body.ref).applied = true;
      const qty = holdings.get(uid) || 0;
      return new Response(JSON.stringify({ ok: true, credited: depositCalls === 1, replayed: depositCalls > 1, balanceQty: qty, crystals: qty / 10000 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/crystal/reward') {
      rewardCalls++;
      const key = uid + ':' + body.source + ':' + body.day;
      if (!rewards.has(key)) { rewards.set(key, body.qty); holdings.set(uid, (holdings.get(uid) || 0) + body.qty); }
      const qty = holdings.get(uid) || 0;
      return new Response(JSON.stringify({ ok: true, credited: rewardCalls === 1, replayed: rewardCalls > 1, balanceQty: qty, crystals: qty / 10000 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/crystal/spend') {
      spendCalls++;
      const prior = spends.get(body.ref);
      if (!prior) {
        const current = holdings.get(uid) || 0;
        if (current < body.qty) return new Response(JSON.stringify({ ok: false, error: { code: 'insufficient_crystals', message: 'yetersiz' } }), { status: 400 });
        spends.set(body.ref, { uid, qty: body.qty });
        holdings.set(uid, current - body.qty);
      } else assert.equal(prior.qty, body.qty);
      const qty = holdings.get(uid) || 0;
      return new Response(JSON.stringify({ ok: true, charged: !prior, replayed: !!prior, balanceQty: qty, crystals: qty / 10000 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/crystal/account') {
      const qty = holdings.get(uid) || 0;
      return new Response(JSON.stringify({ ok: true, linked: true, qty, crystals: qty / 10000 }), { status: 200 });
    }
    throw new Error('Beklenmeyen Banka ucu: ' + url.pathname);
  };

  try {
    const migrated = await call('/api/mikro-klima/id/sync', { hesap: old.j.id + '.' + old.j.token }, id.H);
    assert.equal(migrated.s, 200, JSON.stringify(migrated.j));
    assert.equal(migrated.j.s.bal, oldBalance);
    assert.equal(migrated.j.bank.crystals, oldBalance);
    assert.equal(depositCalls, oldBalance ? 1 : 0, 'eski bakiye Banka’ya bir defa gönderildi');
    assert.equal(rewardCalls, 0, 'eski oturumun bugünkü günlük ödülü ikinci kez verilmedi');
    const link = env.db.prepare('SELECT id_user_id,site_id FROM mikroklima_id_wallets WHERE id_user_id=?').get(id.uid);
    assert.equal(link.site_id, old.j.id, 'eski Klima Site ID hesabı FOREVYE ID’ye bağlandı');
    assert.equal(env.db.prepare('SELECT bal FROM users WHERE id=?').get(old.j.id).bal, 0, 'aktarılmış yerel bakiye sıfırlandı');

    const repeat = await call('/api/mikro-klima/id/sync', {}, id.H);
    assert.equal(repeat.s, 200);
    assert.equal(repeat.j.s.bal, oldBalance);
    assert.equal(depositCalls, oldBalance ? 1 : 0, 'tekrar sync ikinci yatırma üretmedi');
    assert.equal(rewardCalls, 0, 'aynı gün ikinci günlük ödül yok');

    const purchase = await call('/api/mikro-klima/id/buy', { pack: 0, cam: 'CAM-001', idem: 'climate-pack-idem-123456' }, id.H);
    assert.equal(purchase.s, 201, JSON.stringify(purchase.j));
    assert.equal(purchase.j.s.bal, oldBalance - 500);
    const purchaseAgain = await call('/api/mikro-klima/id/buy', { pack: 0, cam: 'CAM-001', idem: 'climate-pack-idem-123456' }, id.H);
    assert.equal(purchaseAgain.s, 200, JSON.stringify(purchaseAgain.j));
    assert.equal(purchaseAgain.j.s.bal, oldBalance - 500);
    assert.equal(spendCalls, 1, 'aynı satın alma anahtarı ikinci kez tahsil edilmedi');
    assert.equal(spends.size, 1);

    assert.equal((await call('/api/sync', {}, { Authorization: 'Bearer ' + old.j.id + '.' + old.j.token })).s, 410, 'eski günlük bakiye ucu kapalı');
    assert.equal((await call('/api/buy', { pack: 0, cam: 'CAM-001' }, { Authorization: 'Bearer ' + old.j.id + '.' + old.j.token })).s, 410, 'eski yerel satın alma ucu kapalı');
    assert.equal((await call('/api/redeem', { code: 'A234567890BCD' }, { Authorization: 'Bearer ' + old.j.id + '.' + old.j.token })).s, 410, 'eski yerel hediye yükleme ucu kapalı');
    assert.equal((await call('/api/admin/add', { to: old.j.id, n: 100 }, { 'X-MK-Admin': 'x'.repeat(24) })).s, 410, 'eski yerel yönetici bakiye yükleme ucu kapalı');
    assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM np_links').get().n, 0, 'Klima hesabı Pass bağlantı tablosuna dokunmadı');
  } finally { globalThis.fetch = nativeFetch; }
});


async function scopedAppSession(env, call, app, redirect, email) {
  await call('/identity/register', { email, password: 'AppScopedParola123' });
  await call('/identity/email/verify', { email, code: lastCode(env) });
  const login = await call('/identity/login', { email, password: 'AppScopedParola123' });
  const H = { Authorization: 'Bearer ' + login.j.accessToken };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const auth = await call('/identity/authorize', { app, redirect, state: 'scoped-state-123456', challenge }, H);
  assert.equal(auth.s, 200, JSON.stringify(auth.j));
  const code = new URL(auth.j.redirect).searchParams.get('code');
  const exchange = await call('/identity/token/exchange', { code, verifier, app, redirect, tokens: true });
  assert.equal(exchange.s, 200, JSON.stringify(exchange.j));
  return { H: { Authorization: 'Bearer ' + exchange.j.accessToken } };
}

test('uygulama kapsamlı ID aboneliği: app token yalnız kendi uygulama yolunda kristal ile satın alır', { skip }, async () => {
  const { env, call } = await setup();
  env.NEXUS_BANK_API_URL = 'https://bank.test';
  const originalFetch = globalThis.fetch;
  let crystals = 1000;
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/ext/crystal/account') return new Response(JSON.stringify({ ok: true, crystals }), { status: 200 });
    if (path === '/api/ext/crystal/spend') {
      const body = JSON.parse(options.body || '{}');
      const cost = Math.round(Number(body.qty || 0) / 10000);
      if (cost > crystals) return new Response(JSON.stringify({ ok: false, error: { code: 'insufficient', message: 'Yetersiz kristal.' } }), { status: 400 });
      crystals -= cost;
      return new Response(JSON.stringify({ ok: true, crystals }), { status: 200 });
    }
    throw new Error('Beklenmeyen Banka isteği: ' + url);
  };
  try {
    const id = await scopedAppSession(env, call, 'cevaplar-kitabi', 'https://frovyes.github.io/cevaplar-kitabi/', 'cevaplar-app@example.com');
    const catalog = await call('/api/app/id/subscriptions/cevaplar-kitabi/catalog', {}, id.H);
    assert.equal(catalog.s, 200, JSON.stringify(catalog.j));
    assert.ok(catalog.j.products.some(p => p.id === 'cevaplar-kitabi-plus-3'));
    const bought = await call('/api/app/id/subscriptions/cevaplar-kitabi/purchase', {
      product_id: 'cevaplar-kitabi-plus-3', periods: 1, idem: 'cevaplar-app-idem-0001'
    }, id.H);
    assert.equal(bought.s, 201, JSON.stringify(bought.j));
    assert.equal(bought.j.paymentSource, 'nexus_bank');
    assert.ok(bought.j.subscriptions.some(s => s.app === 'cevaplar-kitabi' && s.tier === 'plus' && s.active));
    assert.equal(crystals, 900);
    const mId = await scopedAppSession(env, call, 'mantar-pano', 'https://frovyes.github.io/mantarpano/', 'mantar-app@example.com');
    const mCatalog = await call('/api/app/id/subscriptions/mantar-pano/catalog', {}, mId.H);
    assert.equal(mCatalog.s, 200, JSON.stringify(mCatalog.j));
    assert.ok(mCatalog.j.products.some(p => p.id === 'mantar-pro' && p.app === 'mantarpano'));
    const zId = await scopedAppSession(env, call, 'zamanlayici', 'https://mhaforevye.github.io/zamanlayici/', 'zaman-app@example.com');
    const zCatalog = await call('/api/app/id/subscriptions/zamanlayici/catalog', {}, zId.H);
    assert.equal(zCatalog.s, 200, JSON.stringify(zCatalog.j));
    assert.ok(zCatalog.j.products.some(p => p.id === 'timer-plus-3' && p.app === 'zamanlayici'));
    const rId = await scopedAppSession(env, call, 'retro-camera', 'https://mhaforevye.github.io/retro-camera/', 'retro-app@example.com');
    const rCatalog = await call('/api/app/id/subscriptions/retro-camera/catalog', {}, rId.H);
    assert.equal(rCatalog.s, 200, JSON.stringify(rCatalog.j));
    assert.ok(rCatalog.j.products.some(p => p.id === 'retro-premium-3' && p.app === 'retro'));
    const fileId = await scopedAppSession(env, call, 'mikro-dosya-merkezi', 'https://mhaforevye.github.io/Mikro_Dosya_Merkezi/', 'file-center-app@example.com');
    assert.equal((await call('/api/app/id/subscriptions/mikro-dosya-merkezi/state', {}, fileId.H)).s, 200);
    const diffId = await scopedAppSession(env, call, 'mikro-fark', 'https://mhaforevye.github.io/Mikro_Fark/', 'mikro-fark-app@example.com');
    assert.equal((await call('/api/app/id/subscriptions/mikro-fark/state', {}, diffId.H)).s, 200);
    const wrong = await call('/api/app/id/subscriptions/mikro-simulasyon/state', {}, id.H);
    assert.equal(wrong.s, 401, 'bir uygulamanın app tokenı diğer uygulamada geçmez');
  } finally { globalThis.fetch = originalFetch; }
});

test('Nexus Pass legacy import: old KRS membership and its order history are mirrored once without FN charge', { skip }, async (t) => {
  const { env, call } = await setup();
  const originalFetch = globalThis.fetch;
  env.NEXUS_BANK_API_URL = 'https://bank.test';
  const imported = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== env.NEXUS_BANK_API_URL) return originalFetch(input, init);
    const raw = String(init.body || '{}');
    const ts = init.headers?.['x-nx-timestamp'];
    assert.equal(init.headers?.['x-nx-signature'], sign(env.NEXUS_SECRET, ts, raw), 'legacy aktarımı HMAC imzalı olmalı');
    if (url.pathname === '/api/ext/crystal/account') {
      return new Response(JSON.stringify({ ok: true, linked: true, qty: 9000000, crystals: 900 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/crystal/deposit') {
      return new Response(JSON.stringify({ ok: true, credited: true, balanceQty: 9000000, crystals: 900 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/pass/import-legacy') {
      const body = JSON.parse(raw);
      imported.push(...body.records);
      return new Response(JSON.stringify({ ok: true, imported: body.records.length, entitlements: 1, purchases: 1, charged: false }), { status: 200 });
    }
    if (url.pathname === '/api/ext/pass/state') {
      return new Response(JSON.stringify({ ok: true, balance: 900, username: 'legacy', entitlements: [], auto_renew: [] }), { status: 200 });
    }
    throw new Error('Unexpected bank endpoint in legacy Pass test: ' + url.pathname);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const old = await call('/api/init');
  await call('/api/admin/add', { to: old.j.id, n: 1000 }, { 'X-MK-Admin': 'x'.repeat(24) });
  const bought = await call('/api/pass/buy', { tier: 'pro' }, { Authorization: 'Bearer ' + old.j.id + '.' + old.j.token });
  assert.equal(bought.s, 200, JSON.stringify(bought.j));

  const id = await passAppSession(env, call, 'legacy-central-pass@example.com');
  const linked = await call('/api/npass/id/sync', { hesap: old.j.id + '.' + old.j.token }, id.H);
  assert.equal(linked.s, 200, JSON.stringify(linked.j));

  const state = await call('/api/npass/id/pass/state', {}, id.H);
  assert.equal(state.s, 200, JSON.stringify(state.j));
  assert.ok(imported.some(r => r.record_type === 'entitlement' && r.currency === 'KRS' && r.product_id === 'mantar-pro'));
  assert.ok(imported.some(r => r.record_type === 'purchase' && r.legacy_price > 0 && r.currency === 'KRS'));
  assert.ok(imported.every(r => r.currency === 'KRS'), 'eski ücretler FN olarak yeniden etiketlenmez');
  assert.equal(imported.length, 2, 'üyelik özeti ve eski sipariş satırı ayrı ayrı bir kez aktarılır');
});
