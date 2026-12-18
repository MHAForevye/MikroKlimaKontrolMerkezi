import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch (_) {}
const skip = DatabaseSync ? false : 'node:sqlite yok (Node 22.5+ gerekir)';

const APP = { app: 'astcam', redirect: 'https://mhaforevye.github.io/astcam-auth/' };
const b64u = value => Buffer.from(value).toString('base64url');
const verifier = () => Buffer.from(cryptoRandomBytes(32)).toString('base64url');
function cryptoRandomBytes(size) {
  const bytes = new Uint8Array(size);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}
const challenge = value => createHash('sha256').update(value).digest('base64url');
const lastCode = env => /([0-9]{6})/.exec(env.__mail.at(-1).text)[1];

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('schema.sql', 'utf8'));
  const DB = {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const result = db.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; }
      };
      return statement;
    },
    async batch(statements) { const out = []; for (const statement of statements) out.push(await statement.run()); return out; }
  };
  return {
    DB, db, __mail: [], NEXUS_SECRET: 'n'.repeat(32),
    NEXUS_BANK_API_URL: 'https://bank.astcam.test',
    ID_ORIGIN: 'https://mhaforevye.github.io',
    MARKET_ORIGIN: 'https://mhaforevye.github.io,https://frovyes.github.io'
  };
}

async function setup() {
  const worker = (await import('../worker/index.js')).default;
  const env = makeEnv();
  let ip = 0;
  const raw = (method, path, body, headers = {}) => worker.fetch(new Request('https://worker.test' + path, {
    method,
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '10.0.0.' + (++ip), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  const call = async (path, body = {}, headers = {}, method = 'POST') => {
    const response = await raw(method, path, method === 'GET' ? undefined : body, headers);
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const register = async (email) => {
    await call('/identity/register', { email, password: 'AstCamPass12345' });
    const verified = await call('/identity/email/verify', { email, code: lastCode(env) });
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    const login = await call('/identity/login', { email, password: 'AstCamPass12345' });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    const authorization = { Authorization: 'Bearer ' + login.data.accessToken };
    const profile = await call('/identity/profile', {}, authorization, 'GET');
    assert.equal(profile.status, 200, JSON.stringify(profile.data));
    return { authorization, userId: profile.data.userId };
  };
  const loginApp = async (idUser, redirect = APP.redirect) => {
    const v = verifier();
    const state = 'astcam-state-123456789';
    const authorized = await call('/identity/authorize', {
      app: 'astcam', redirect, state, challenge: challenge(v)
    }, idUser.authorization);
    assert.equal(authorized.status, 200, JSON.stringify(authorized.data));
    const code = new URL(authorized.data.redirect).searchParams.get('code');
    const exchanged = await call('/identity/token/exchange', {
      code, verifier: v, app: 'astcam', redirect
    });
    assert.equal(exchanged.status, 200, JSON.stringify(exchanged.data));
    return { Authorization: 'Bearer ' + exchanged.data.accessToken };
  };
  return { env, db: env.db, raw, call, register, loginApp };
}

function installFakeBank(env) {
  const originalFetch = globalThis.fetch;
  const spends = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== env.NEXUS_BANK_API_URL) return originalFetch(input, init);
    const body = JSON.parse(String(init.body || '{}'));
    if (url.pathname === '/api/ext/crystal/account') {
      return new Response(JSON.stringify({ ok: true, linked: true, crystals: 500, qty: 5000000 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/crystal/spend') {
      spends.push(body);
      return new Response(JSON.stringify({ ok: true, spent: true, crystals: 470, balanceQty: 4700000 }), { status: 200 });
    }
    if (url.pathname === '/api/ext/pass/import-legacy') {
      return new Response(JSON.stringify({ ok: true, imported: 0 }), { status: 200 });
    }
    throw new Error('Beklenmeyen Banka yolu: ' + url.pathname);
  };
  return { spends, restore() { globalThis.fetch = originalFetch; } };
}

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const privateJwk = { ...privateKey.export({ format: 'jwk' }), alg: 'ES256', use: 'sig', key_ops: ['sign'], ext: true };

function verifyEntitlement(token) {
  const [encoded, signature] = token.split('.');
  const valid = verify(
    'sha256', Buffer.from(encoded, 'ascii'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')
  );
  assert.equal(valid, true, 'ES256 imzası doğrulanmalı');
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
}

test('AstCam: ID uygulama kaydı ve iki GitHub hesabının köprü dönüş adresleri', { skip }, async () => {
  const { call, register, loginApp } = await setup();
  const user = await register('astcam-redirect@example.test');
  for (const redirect of [
    'https://mhaforevye.github.io/astcam-auth/',
    'https://frovyes.github.io/astcam-auth/'
  ]) {
    const info = await call('/identity/authorize/info', { app: 'astcam', redirect }, user.authorization);
    assert.equal(info.status, 200, JSON.stringify(info.data));
    const token = await loginApp(user, redirect);
    assert.match(token.Authorization, /^Bearer [A-Za-z0-9_-]{30,64}$/);
  }
  const bad = await call('/identity/authorize/info', {
    app: 'astcam', redirect: 'https://evil.example/astcam-auth/'
  }, user.authorization);
  assert.equal(bad.data.code, 'BAD_REDIRECT');
});

test('AstCam: 3 günlük deneme yetkisi ES256 ile imzalanır; hesap yaşı dolunca token verilmez', { skip }, async () => {
  const { env, db, call, register, loginApp } = await setup();
  env.ASTCAM_SIGN_KEY = JSON.stringify(privateJwk);
  const user = await register('astcam-trial@example.test');
  const appToken = await loginApp(user);
  const headers = { ...appToken };
  const iid = '2d6a8c42-3b30-4bb9-a6d5-2d3f6c8a1d40';
  const trial = await call('/api/astcam/id/entitlement', { iid }, headers);
  assert.equal(trial.status, 200, JSON.stringify(trial.data));
  assert.equal(trial.data.state, 'trial');
  assert.equal(trial.data.pricePerDay, 30);
  assert.ok(trial.data.until - trial.data.serverTime > 2 * 86400);
  const payload = verifyEntitlement(trial.data.token);
  assert.equal(payload.app, 'astcam');
  assert.equal(payload.uid, user.userId);
  assert.equal(payload.iid, iid);
  assert.equal(payload.st, 'trial');
  assert.equal(payload.exp, trial.data.until * 1000);

  db.prepare('UPDATE id_users SET created=? WHERE id=?').run(Date.now() - 4 * 86400 * 1000, user.userId);
  const expired = await call('/api/astcam/id/entitlement', { iid }, headers);
  assert.equal(expired.status, 200);
  assert.equal(expired.data.state, 'expired');
  assert.equal(expired.data.token, undefined);
});

test('AstCam: abonelik kataloğu yalnızca AstCam ürünü gösterir; 30 kristal/gün tahsil edilir ve yetki active olur', { skip }, async () => {
  const { env, call, register, loginApp } = await setup();
  env.ASTCAM_SIGN_KEY = JSON.stringify(privateJwk);
  const bank = installFakeBank(env);
  try {
    const user = await register('astcam-buy@example.test');
    const token = await loginApp(user);
    const catalog = await call('/api/app/id/subscriptions/astcam/catalog', {}, token);
    assert.equal(catalog.status, 200, JSON.stringify(catalog.data));
    assert.equal(catalog.data.products.length, 1);
    assert.equal(catalog.data.products[0].id, 'astcam-pro-1');
    assert.equal(catalog.data.products[0].price, 30);
    assert.equal(catalog.data.products[0].durationSec, 86400);

    const crossApp = await call('/api/app/id/subscriptions/astcam/purchase', {
      product_id: 'cevaplar-kitabi-plus-3', periods: 1, idem: 'astcam-cross-app-001'
    }, token);
    assert.equal(crossApp.status, 403);
    assert.equal(crossApp.data.code, 'subscription_app_mismatch');
    assert.equal(bank.spends.length, 0, 'başka uygulamanın ürünü için Banka tahsilatı yapılmamalı');

    const bought = await call('/api/app/id/subscriptions/astcam/purchase', {
      product_id: 'astcam-pro-1', periods: 1, idem: 'astcam-purchase-0001'
    }, token);
    assert.equal(bought.status, 201, JSON.stringify(bought.data));
    assert.equal(bought.data.order.cost, 30);
    assert.equal(bank.spends.length, 1);
    assert.equal(bank.spends[0].qty, 300000);

    const entitlement = await call('/api/astcam/id/entitlement', {
      iid: '2d6a8c42-3b30-4bb9-a6d5-2d3f6c8a1d40'
    }, token);
    assert.equal(entitlement.status, 200, JSON.stringify(entitlement.data));
    assert.equal(entitlement.data.state, 'active');
    assert.equal(verifyEntitlement(entitlement.data.token).st, 'active');

    const wrongAppToken = await call('/api/app/id/subscriptions/nexus-pass/state', {}, token);
    assert.equal(wrongAppToken.status, 401, 'AstCam oturumu Nexus Pass yolunda kabul edilmemeli');
  } finally {
    bank.restore();
  }
});

test('AstCam: yetki imza anahtarı yoksa kamera açacak token üretilmez', { skip }, async () => {
  const { call, register, loginApp } = await setup();
  const user = await register('astcam-nosign@example.test');
  const token = await loginApp(user);
  const result = await call('/api/astcam/id/entitlement', {
    iid: '2d6a8c42-3b30-4bb9-a6d5-2d3f6c8a1d40'
  }, token);
  assert.equal(result.status, 503);
  assert.equal(result.data.code, 'astcam_signing_unavailable');
});
