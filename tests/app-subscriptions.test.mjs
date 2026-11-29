import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch (_) {}
const skip = DatabaseSync ? false : 'node:sqlite yok (Node 22.5+ gerekir)';

function envOf() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('schema.sql', 'utf8'));
  const DB = {
    prepare(sql) {
      let args = [];
      const q = {
        bind(...v) { args = v; return q; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; }
      };
      return q;
    },
    async batch(list) { const out=[]; for (const q of list) out.push(await q.run()); return out; }
  };
  return { DB, ADMIN_TOKEN: 'a'.repeat(32), NEXUS_SECRET: 'n'.repeat(32), MARKET_ORIGIN: 'https://mhaforevye.github.io', RETRO_ORIGIN: 'https://mhaforevye.github.io', db };
}
async function setup() {
  const worker = (await import('../worker/index.js')).default, env = envOf();
  const call = async (path, body={}, headers={}) => {
    const r = await worker.fetch(new Request('https://worker.test'+path, {
      method:'POST', headers:{'content-type':'application/json', ...headers}, body:JSON.stringify(body)
    }), env);
    return { status:r.status, data:await r.json() };
  };
  return { env, call };
}

test('Retro Camera kodu: yönetici üretir, doğru uygulama/cihazla etkinleşir ve verify çalışır', { skip }, async () => {
  const { call } = await setup();
  const admin = { 'X-MK-Admin':'a'.repeat(32) };
  const made = await call('/api/admin/rpass', { tier:'premium', days:3 }, admin);
  assert.equal(made.status, 200);
  assert.equal(made.data.ok, 1);
  assert.equal(made.data.days, 3);
  const body = { code:made.data.code, app:'retro', device:'0123456789abcdef0123456789abcdef', v:1 };
  const redeemed = await call('/api/retro/redeem', body);
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.data.ok, true);
  assert.equal(redeemed.data.app, 'retro');
  assert.equal(redeemed.data.plan, 'premium');
  assert.ok(redeemed.data.expiresAt > Date.now());
  const verified = await call('/api/retro/verify', body);
  assert.equal(verified.status, 200);
  assert.equal(verified.data.ok, true);
});

test('uygulama abonelik kataloğu: fiyat/süre istemciden değil Worker tarifesinden gelir', { skip }, async () => {
  const { call } = await setup();
  const init = await call('/api/init');
  const auth = { Authorization:'Bearer '+init.data.id+'.'+init.data.token };
  const result = await call('/api/subscriptions/catalog', {}, auth);
  assert.equal(result.status, 200);
  const products = result.data.products;
  const plus = products.find(x => x.id==='cevaplar-kitabi-plus-3');
  assert.equal(plus.price, 100);
  assert.equal(plus.durationSec, 3*86400);
  assert.ok(products.some(x => x.id==='retro-premium-3'));
  assert.ok(products.some(x => x.id==='retro-premium-3'));
});


test('Retro Camera kristal satın alımı: sunucu tarifesi kullanılır, bakiye düşer ve kod hesaba kaydolur', { skip }, async () => {
  const { call } = await setup();
  const init = await call('/api/init');
  const auth = { Authorization:'Bearer '+init.data.id+'.'+init.data.token };
  await call('/api/admin/add', { to:init.data.id, n:500 }, { 'X-MK-Admin':'a'.repeat(32) });
  const bought = await call('/api/rpass/buy', { tier:'premium', days:3, cost:1 }, auth);
  assert.equal(bought.status, 200, JSON.stringify(bought.data));
  assert.equal(bought.data.rpass.days, 3);
  assert.equal(bought.data.rpass.cost, 250);
  assert.ok(bought.data.s.rpasses.some(x => x.c === bought.data.rpass.c));
  assert.equal(bought.data.s.bal, 280);
});
