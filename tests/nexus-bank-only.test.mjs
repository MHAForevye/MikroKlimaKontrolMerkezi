import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('FOREVYE ID Pass sync reads the Bank ledger and never claims a local KRS daily reward', () => {
  const source = read('worker/nexus.js');
  const sync = source.slice(source.indexOf('async function idSync'), source.indexOf('async function idCrystalState'));
  assert.match(sync, /migrateLegacyCrystalBalance/);
  assert.match(sync, /bankService\(env, identity, '\/api\/ext\/crystal\/account'\)/);
  assert.match(sync, /result\.s\.bal = Number\(bank\.data\.crystals/);
  assert.match(sync, /crystalSource: 'nexus_bank'/);
  assert.doesNotMatch(sync, /claimDaily\(/);
  assert.match(source, /status === 'refunded'/);
  assert.match(source, /DELETE FROM crystal_bank_migrations WHERE uid=\? AND status='refunded'/);
});

test('FOREVYE ID Pass subscriptions and Astrophoto packs debit Bank with stable idempotency refs', () => {
  const source = read('worker/nexus.js');
  const subs = source.slice(source.indexOf('async function idSubscriptionApi'), source.indexOf('async function idShareCode'));
  assert.match(subs, /\/api\/ext\/crystal\/spend/);
  assert.match(subs, /nexus_pass_subscription/);
  assert.match(subs, /'_sub_' \+ idem/);
  assert.match(subs, /auto_renew=0/);
  assert.match(source, /async function idPackPurchase/);
  assert.match(source, /nexus_pass_pack/);
  assert.match(source, /'_pack_' \+ idem/);
});

test('ID Pass subscription API supports bank-funded purchases without decrementing users.bal', () => {
  const source = read('worker/index.js');
  const api = source.slice(source.indexOf('async function subscriptionApi'), source.indexOf('async function processSubscriptionRenewals'));
  assert.match(api, /opts\.chargeBank/);
  assert.match(api, /subscription_bank/);
  assert.match(api, /auto_renew=0/);
  assert.match(api, /paymentSource:typeof opts\.chargeBank==='function'\?'nexus_bank':'local'/);
});
