import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac, createHash } from 'node:crypto';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch (_) {}
const skip = DatabaseSync ? false : 'node:sqlite yok (Node 22.5+ gerekir)';

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('schema.sql', 'utf8'));
  const DB = {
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
    async batch(sts) { const out = []; for (const st of sts) out.push(await st.run()); return out; }
  };
  return { DB, db, NEXUS_SECRET: 'n'.repeat(32), NEXUS_BANK_API_URL: 'https://forevye-nexus.forevyenexus.workers.dev' };
}

async function setup() {
  const mod = await import('../worker/index.js');
  const env = makeEnv();
  const uid = 'usr_0123456789abcdef';
  const token = 'a'.repeat(43);
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  env.db.prepare(`INSERT INTO id_users(id,email,salt,hash,verified,created,apps)
    VALUES(?,?,?,?,?,?,?)`).run(uid, 'mustafa@example.com', 'salt', 'hash', 1, now, JSON.stringify({ 'asfalt-ruzgari': { connected: true } }));
  env.db.prepare(`INSERT INTO id_app_sessions(id,uid,app,a_hash,r_hash,a_exp,r_exp,created,last,revoked)
    VALUES(?,?,?,?,?,?,?,?,?,0)`).run('session_asfalt_1', uid, 'asfalt-ruzgari', tokenHash, 'r'.repeat(64), now + 60 * 60 * 1000, now + 30 * 86400 * 1000, now, now);
  const call = async (path, body = {}, origin = 'https://frovyes.github.io') => {
    const r = await mod.default.fetch(new Request('https://mikro.test' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, origin },
      body: JSON.stringify(body)
    }), env);
    return { status: r.status, json: await r.json(), headers: r.headers };
  };
  return { env, uid, token, call, mod };
}

test('Asfalt Rüzgârı banka köprüsü: ID app token doğrulanır ve Mikro-Klima Nexus isteğini HMAC ile imzalar', { skip }, async () => {
  const { env, uid, call, mod } = await setup();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, linked: true, fn: 640, rate: 1 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const preflight = await mod.default.fetch(new Request('https://mikro.test/api/asfalt-ruzgari/id/game/state', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://frovyes.github.io',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type'
      }
    }), env);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://frovyes.github.io');

    const result = await call('/api/asfalt-ruzgari/id/game/state');
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.fn, 640);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, env.NEXUS_BANK_API_URL + '/api/ext/game/account');
    const raw = calls[0].init.body;
    const ts = calls[0].init.headers['x-nx-timestamp'];
    const expected = createHmac('sha256', env.NEXUS_SECRET).update(ts + '.' + raw).digest('hex');
    assert.equal(calls[0].init.headers['x-nx-signature'], expected);
    const body = JSON.parse(raw);
    assert.equal(body.id_user_id, uid);
    assert.equal(body.email_verified, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Asfalt Rüzgârı dönüşümü: sabit işlem referansı ile Nexus external-game uç noktasına gider', { skip }, async () => {
  const { env, call } = await setup();
  const originalFetch = globalThis.fetch;
  let sent = null;
  globalThis.fetch = async (url, init) => {
    sent = { url: String(url), init };
    return new Response(JSON.stringify({ ok: true, fn: 200, gold: 200, txRef: 'tx_game_1', fnBalance: 440, replayed: false }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const idem = 'g0123456789abcdefghijk';
    const result = await call('/api/asfalt-ruzgari/id/game/convert', { fn: 200, idem });
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.gold, 200);
    assert.equal(result.json.fnBalance, 440);
    assert.equal(sent.url, env.NEXUS_BANK_API_URL + '/api/ext/game/convert');
    const body = JSON.parse(sent.init.body);
    assert.equal(body.fn, 200);
    assert.match(body.ref, /^gld_[a-f0-9]{40}$/);
    const again = await call('/api/asfalt-ruzgari/id/game/convert', { fn: 200, idem });
    assert.equal(again.json.ok, true);
    assert.equal(JSON.parse(sent.init.body).ref, body.ref);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Asfalt Rüzgârı köprüsü: başka uygulamanın ID jetonu reddedilir', { skip }, async () => {
  const { env, token } = await setup();
  const mod = await import('../worker/index.js');
  const r = await mod.default.fetch(new Request('https://mikro.test/api/asfalt-ruzgari/id/game/state', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + 'b'.repeat(43), origin: 'https://frovyes.github.io' },
    body: '{}'
  }), env);
  assert.equal(r.status, 401);
});
