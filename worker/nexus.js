/* Nexus Pass (kristalle üyelik) + Nexus bankası için sunucudan sunucuya hediye kartı bozdurma.
   index.js'ten `makeNexus(ctx)` ile bağlanır (ctx: ortak yardımcılar). Fiyatlar/süreler sadece NP bloğunda belirlenir. */

import { sendMail } from './mail.js';

export const NP = {
  // dur: saniye, price: kristal. Tarayıcının gönderdiği tutar HİÇ kullanılmaz.
  products: [
    { id: 'p1', app: 'FOREVYE Photos', name: 'Premium 3 Gün', desc: 'Sınırsız yedekleme ve reklamsız kullanım.', features: ['Sınırsız yedekleme', 'Reklamsız kullanım'], dur: 72 * 3600, price: 150, status: 'on', version: 1 },
    { id: 'p2', app: 'FOREVYE Photos', name: 'Premium 30 Gün', desc: 'Sınırsız yedekleme ve gelişmiş düzenleme.', features: ['Sınırsız yedekleme', 'Gelişmiş düzenleme', 'Reklamsız kullanım'], dur: 30 * 86400, price: 900, status: 'on', version: 1 },
    { id: 'p3', app: 'FOREVYE Notes', name: 'Premium 7 Gün', desc: 'Sınırsız not defteri ve etiketler.', features: ['Sınırsız not defteri', 'Etiketler'], dur: 168 * 3600, price: 300, status: 'on', version: 1 },
    { id: 'p4', app: 'FOREVYE Vault', name: 'Premium 30 Gün', desc: 'Genişletilmiş şifreli depolama.', features: ['Genişletilmiş depolama', 'Şifreli paylaşım'], dur: 30 * 86400, price: 1200, status: 'on', version: 1 },
    { id: 'p5', app: 'FOREVYE Notes', name: 'Premium Eski Paket', desc: 'Satıştan kaldırıldı.', features: [], dur: 86400, price: 50, status: 'off', version: 1 }
  ],
  perPage: 5, maxPage: 200
};
const prod = id => NP.products.find(p => p.id === String(id)) || null;

export function makeNexus(c) {
  const { json, fail, sha256hex, rndStr, rndInt, eq, nowSec, addLog, rlBump, rlCount, tooMany, toInt, auth, AB, CFG, stamp, state, claimDaily, subscriptionApi, ensureSubscriptions } = c;
  const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
  const nowMs = () => Date.now();
  const te = new TextEncoder();
  function b64url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  async function signAstcam(env, payload) {
    const raw = env.ASTCAM_SIGN_KEY;
    if (!raw) throw new Error('ASTCAM_SIGN_KEY is not configured');
    const jwk = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d) throw new Error('ASTCAM_SIGN_KEY is not a P-256 private JWK');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const encoded = b64url(te.encode(JSON.stringify(payload)));
    const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(encoded)));
    if (signature.length !== 64) throw new Error('Unexpected ES256 signature length');
    return encoded + '.' + b64url(signature);
  }
  const idSchemaReady = new WeakSet();
  async function ensureIdWalletSchema(env) {
    if (idSchemaReady.has(env.DB)) return;
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS np_links (uid TEXT PRIMARY KEY, site_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL)'),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS crystal_bank_transfers (
        ref TEXT PRIMARY KEY, uid TEXT NOT NULL, id_user_id TEXT NOT NULL, site_id TEXT NOT NULL,
        idem TEXT NOT NULL, crystals INTEGER NOT NULL CHECK(crystals > 0), qty INTEGER NOT NULL CHECK(qty > 0),
        status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(uid, idem)
      )`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_crystal_bank_transfers_uid ON crystal_bank_transfers(uid, created_at DESC)'),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS crystal_bank_migrations (
        uid TEXT PRIMARY KEY, site_id TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
        crystals INTEGER NOT NULL CHECK(crystals > 0), qty INTEGER NOT NULL CHECK(qty > 0),
        status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS npass_bank_orders (
        uid TEXT NOT NULL, idem TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(uid, idem)
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS npass_share_codes (
        uid TEXT NOT NULL, product_id TEXT NOT NULL, kind TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(uid, product_id)
      )`)
    ]);
    idSchemaReady.add(env.DB);
  }

  async function idIdentity(env, uid, requireVerified = false) {
    const row = await env.DB.prepare('SELECT id,email,verified FROM id_users WHERE id=?').bind(uid).first();
    if (!row || !row.email || (requireVerified && !row.verified)) return null;
    return { id: row.id, email: String(row.email).trim().toLowerCase(), emailVerified: !!row.verified };
  }

  async function walletForId(env, a, b = {}) {
    await ensureIdWalletSchema(env);
    let link = await env.DB.prepare('SELECT site_id FROM np_links WHERE uid=?').bind(a.uid).first();
    // İlk cihazdaki eski Site ID + anahtar, FOREVYE ID hesabına bir defa bağlanır.
    // Sonraki cihazlarda istemcinin eski anahtara ihtiyacı kalmaz.
    if (!link && b.hesap) {
      const m = /^(\d{8})\.([A-Za-z0-9_-]{20,64})$/.exec(String(b.hesap).trim());
      const legacy = m && await auth(new Request('https://x/', { headers: { Authorization: 'Bearer ' + m[1] + '.' + m[2] } }), env);
      if (!legacy) return fail('Mevcut kristal hesabı doğrulanamadı; bakiye güvenliği için yeni hesap açılmadı.', 401);
      try {
        await env.DB.prepare('INSERT INTO np_links(uid,site_id,at) VALUES(?,?,?)').bind(a.uid, legacy.id, nowMs()).run();
      } catch (_) {
        return fail('Bu kristal hesabı başka bir FOREVYE ID hesabına bağlı.', 409);
      }
      link = { site_id: legacy.id };
    }
    if (!link) {
      // İlk kez FOREVYE ID ile giren kullanıcıya sunucuda cüzdan açılır; gizli anahtar tarayıcıya verilmez.
      for (let i = 0; i < 8 && !link; i++) {
        const id = String(10000000 + rndInt(90000000));
        const secret = rndStr(40, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-');
        try {
          await env.DB.batch([
            env.DB.prepare('INSERT INTO users(id,token_hash,created) VALUES(?,?,?)').bind(id, await sha256hex(secret), nowSec()),
            env.DB.prepare('INSERT INTO np_links(uid,site_id,at) VALUES(?,?,?)').bind(a.uid, id, nowMs())
          ]);
          link = { site_id: id };
        } catch (_) { /* eşzamanlı ilk giriş veya ID çakışması: bağlantıyı tekrar oku */
          link = await env.DB.prepare('SELECT site_id FROM np_links WHERE uid=?').bind(a.uid).first();
        }
      }
    }
    if (!link) return fail('FOREVYE ID kristal hesabı oluşturulamadı. Tekrar dene.', 500);
    const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(link.site_id).first();
    return u || fail('FOREVYE ID hesabına bağlı kristal cüzdanı bulunamadı.', 409);
  }

  async function serviceHmac(secret, message) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
  }
  async function bankService(env, identity, path, extra = {}) {
    if (!identity || !identity.emailVerified) return { ok: false, status: 403, error: 'FOREVYE ID e-posta doğrulaması gerekli.' };
    if (!env.NEXUS_SECRET || env.NEXUS_SECRET.length < 16) return { ok: false, status: 503, error: 'Banka bağlantı anahtarı sunucuda ayarlı değil.' };
    const base = String(env.NEXUS_BANK_API_URL || '').replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) return { ok: false, status: 503, error: 'Banka API adresi geçersiz.' };
    const raw = JSON.stringify({ id_user_id: identity.id, email: identity.email, email_verified: true, ...extra });
    const ts = String(Date.now());
    const signature = await serviceHmac(env.NEXUS_SECRET, ts + '.' + raw);
    let response;
    try {
      response = await fetch(base + path, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-nx-timestamp': ts, 'x-nx-signature': signature },
        body: raw, cache: 'no-store', signal: AbortSignal.timeout(10000)
      });
    } catch (_) { return { ok: false, status: 503, error: 'Banka bağlantısına ulaşılamadı. Aktarım beklemede; aynı işlemi tekrar deneyebilirsin.', network: true }; }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) {
      const e = data.error || {};
      return { ok: false, status: response.status, error: e.message || e.code || 'Banka işlemi tamamlanamadı.', code: e.code || '' };
    }
    return { ok: true, data };
  }

  // Eski Mikro-Klima kristal cüzdanında kalmış bakiye ilk ID eşleşmesinde tek sefer
  // Banka'ya taşınır. Aynı ref tekrar kullanıldığı için ağ tekrarı çift kredi oluşturmaz.
  async function migrateLegacyCrystalBalance(env, a, u, identity) {
    await ensureIdWalletSchema(env);
    let migration = await env.DB.prepare('SELECT * FROM crystal_bank_migrations WHERE uid=?').bind(a.uid).first();
    // Banka geçici olarak hesabı bulamadıysa yerel tutar iade edilir. Sonraki senkronizasyonda
    // aynı sabit Banka referansıyla tekrar denenebilmesi için iade kaydını temizle.
    if (migration && migration.status === 'refunded') {
      await env.DB.prepare("DELETE FROM crystal_bank_migrations WHERE uid=? AND status='refunded'").bind(a.uid).run();
      migration = null;
    }
    if (!migration) {
      const current = await env.DB.prepare('SELECT bal FROM users WHERE id=?').bind(u.id).first();
      const crystals = Math.max(0, Math.floor(Number(current && current.bal || 0)));
      if (crystals > 0) {
        const ref = 'mkx_' + a.uid.slice(4) + '_legacy';
        const t = nowSec(), qty = crystals * 10000;
        await env.DB.batch([
          env.DB.prepare(`UPDATE users SET bal=bal-?,spent=spent+? WHERE id=? AND bal>=?
            AND NOT EXISTS(SELECT 1 FROM crystal_bank_migrations WHERE uid=?)`)
            .bind(crystals, crystals, u.id, crystals, a.uid),
          env.DB.prepare(`INSERT OR IGNORE INTO crystal_bank_migrations(uid,site_id,ref,crystals,qty,status,created_at,updated_at)
            SELECT ?,?,?,?,?, 'pending',?,? WHERE changes()=1`)
            .bind(a.uid, u.id, ref, crystals, qty, t, t),
          env.DB.prepare(`INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'bank_legacy_migration', ?, ?, ?
            WHERE EXISTS(SELECT 1 FROM crystal_bank_migrations WHERE uid=? AND ref=?)
              AND NOT EXISTS(SELECT 1 FROM log WHERE uid=? AND kind='bank_legacy_migration' AND ref=?)`)
            .bind(u.id, -crystals, ref, stamp(), a.uid, ref, u.id, ref)
        ]);
        migration = await env.DB.prepare('SELECT * FROM crystal_bank_migrations WHERE uid=?').bind(a.uid).first();
      }
    }
    if (!migration || migration.status === 'completed') return { ok: true };
    const moved = await bankService(env, identity, '/api/ext/crystal/deposit', {
      source: 'mikroklima_wallet', ref: migration.ref, qty: Number(migration.qty)
    });
    if (!moved.ok) {
      if (moved.status >= 400 && moved.status < 500 && moved.status !== 408 && moved.status !== 429) {
        const t = nowSec();
        await env.DB.batch([
          env.DB.prepare("UPDATE crystal_bank_migrations SET status='refunded',updated_at=? WHERE uid=? AND status='pending'")
            .bind(t, a.uid),
          env.DB.prepare('UPDATE users SET bal=bal+?,spent=MAX(0,spent-?) WHERE id=? AND changes()=1')
            .bind(Number(migration.crystals), Number(migration.crystals), u.id),
          env.DB.prepare("INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'bank_legacy_migration_refund', ?, ?, ? WHERE changes()=1")
            .bind(u.id, Number(migration.crystals), migration.ref, stamp())
        ]);
      }
      return { ok: false, status: moved.status || 503, error: moved.error || 'Eski kristal bakiyesi Banka\'ya taşınamadı.' };
    }
    await env.DB.prepare("UPDATE crystal_bank_migrations SET status='completed',updated_at=? WHERE uid=? AND status='pending'")
      .bind(nowSec(), a.uid).run();
    return { ok: true, data: moved.data };
  }

  // Mikro-Klima cüzdanı Pass'in np_links tablosundan ayrı tutulur:
  // aynı FOREVYE ID kullanıcısının iki eski uygulama hesabı varsa birbirine karışmaz.
  const climateSchemaReady = new WeakSet();
  async function ensureClimateIdSchema(env) {
    if (climateSchemaReady.has(env.DB)) return;
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS mikroklima_id_wallets (
        id_user_id TEXT PRIMARY KEY, site_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS mikroklima_bank_migrations (
        id_user_id TEXT PRIMARY KEY, site_id TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
        crystals INTEGER NOT NULL CHECK(crystals >= 0), qty INTEGER NOT NULL CHECK(qty >= 0),
        status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS mikroklima_bank_orders (
        id_user_id TEXT NOT NULL, idem TEXT NOT NULL, site_id TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(id_user_id, idem)
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS mikroklima_admin_credits (
        id_user_id TEXT NOT NULL, idem TEXT NOT NULL, site_id TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
        crystals INTEGER NOT NULL CHECK(crystals > 0), status TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(id_user_id, idem)
      )`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_mikroklima_id_wallet_site ON mikroklima_id_wallets(site_id)')
    ]);
    climateSchemaReady.add(env.DB);
  }

  async function climateWalletForId(env, a, b = {}) {
    await ensureClimateIdSchema(env);
    let link = await env.DB.prepare('SELECT site_id FROM mikroklima_id_wallets WHERE id_user_id=?').bind(a.uid).first();
    if (!link) {
      let legacy = null;
      if (b.hesap) {
        const m = /^(\d{8})\.([A-Za-z0-9_-]{20,64})$/.exec(String(b.hesap).trim());
        if (!m) return fail('Eski Mikro-Klima hesabı biçimi geçersiz.', 400);
        legacy = await auth(new Request('https://x/', { headers: { Authorization: 'Bearer ' + m[1] + '.' + m[2] } }), env);
        if (!legacy) return fail('Eski Mikro-Klima hesabı doğrulanamadı; bakiye güvenliği için bağlantı kurulmadı.', 401);
      }
      if (legacy) {
        try {
          await env.DB.prepare('INSERT INTO mikroklima_id_wallets(id_user_id,site_id,created_at) VALUES(?,?,?)')
            .bind(a.uid, legacy.id, nowSec()).run();
          link = { site_id: legacy.id };
        } catch (_) {
          link = await env.DB.prepare('SELECT site_id FROM mikroklima_id_wallets WHERE id_user_id=?').bind(a.uid).first();
          if (!link || link.site_id !== legacy.id) return fail('Bu eski Mikro-Klima hesabı başka bir FOREVYE ID hesabına bağlı.', 409);
        }
      } else {
        // İlk ID girişi: eski hesap anahtarı yoksa sunucuda gizli anahtarlı, tarayıcıya açılmayan gölge kayıt.
        for (let i = 0; i < 8 && !link; i++) {
          const id = String(10000000 + rndInt(90000000));
          const secret = rndStr(40, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-');
          try {
            await env.DB.batch([
              env.DB.prepare('INSERT INTO users(id,token_hash,created) VALUES(?,?,?)').bind(id, await sha256hex(secret), nowSec()),
              env.DB.prepare('INSERT INTO mikroklima_id_wallets(id_user_id,site_id,created_at) VALUES(?,?,?)').bind(a.uid, id, nowSec())
            ]);
            link = { site_id: id };
          } catch (_) {
            link = await env.DB.prepare('SELECT site_id FROM mikroklima_id_wallets WHERE id_user_id=?').bind(a.uid).first();
          }
        }
      }
    }
    if (!link) return fail('FOREVYE ID için Mikro-Klima hesabı açılamadı. Tekrar dene.', 500);
    const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(link.site_id).first();
    return u || fail('FOREVYE ID hesabına bağlı Mikro-Klima kaydı bulunamadı.', 409);
  }

  // Eski Klima bakiyesi, Banka'da tek sabit referansla bir kez yatırılır. Ağ hatasında yerel bakiye
  // beklemede tutulur; kullanıcı bakiyesini kaybetmez ve tekrar denemede Banka çift kredi vermez.
  async function migrateClimateBalance(env, a, u, identity) {
    await ensureClimateIdSchema(env);
    let migration = await env.DB.prepare('SELECT * FROM mikroklima_bank_migrations WHERE id_user_id=?').bind(a.uid).first();
    if (!migration) {
      const current = await env.DB.prepare('SELECT bal FROM users WHERE id=?').bind(u.id).first();
      const crystals = Math.max(0, Math.floor(Number(current && current.bal || 0)));
      const ref = 'mkx_' + a.uid.slice(4) + '_climate_' + u.id;
      const qty = crystals * 10000, t = nowSec();
      if (crystals > 0) {
        await env.DB.batch([
          env.DB.prepare(`UPDATE users SET bal=bal-?,spent=spent+? WHERE id=? AND bal>=?
            AND NOT EXISTS(SELECT 1 FROM mikroklima_bank_migrations WHERE id_user_id=?)`)
            .bind(crystals, crystals, u.id, crystals, a.uid),
          env.DB.prepare(`INSERT OR IGNORE INTO mikroklima_bank_migrations(id_user_id,site_id,ref,crystals,qty,status,created_at,updated_at)
            SELECT ?,?,?,?,?, 'pending',?,? WHERE changes()=1`)
            .bind(a.uid, u.id, ref, crystals, qty, t, t),
          env.DB.prepare(`INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'bank_legacy_migration', ?, ?, ?
            WHERE EXISTS(SELECT 1 FROM mikroklima_bank_migrations WHERE id_user_id=? AND ref=?)
              AND NOT EXISTS(SELECT 1 FROM log WHERE uid=? AND kind='bank_legacy_migration' AND ref=?)`)
            .bind(u.id, -crystals, ref, stamp(), a.uid, ref, u.id, ref)
        ]);
      } else {
        await env.DB.prepare(`INSERT OR IGNORE INTO mikroklima_bank_migrations
          (id_user_id,site_id,ref,crystals,qty,status,created_at,updated_at) VALUES(?,?,?,?,?,'completed',?,?)`)
          .bind(a.uid, u.id, ref, 0, 0, t, t).run();
      }
      migration = await env.DB.prepare('SELECT * FROM mikroklima_bank_migrations WHERE id_user_id=?').bind(a.uid).first();
    }
    if (!migration || migration.status === 'completed') return { ok: true };
    const moved = await bankService(env, identity, '/api/ext/crystal/deposit', {
      source: 'mikroklima_wallet', ref: migration.ref, qty: Number(migration.qty)
    });
    if (!moved.ok) return { ok: false, status: moved.status || 503, error: moved.error || 'Eski Mikro-Klima bakiyesi Banka\'ya taşınamadı.', code: moved.code || 'bank_migration_pending' };
    await env.DB.prepare("UPDATE mikroklima_bank_migrations SET status='completed',updated_at=? WHERE id_user_id=? AND status='pending'")
      .bind(nowSec(), a.uid).run();
    return { ok: true, data: moved.data };
  }

  async function climateDailyReward(env, a, identity, u, hint) {
    const day = typeof c.today === 'function' ? c.today() : new Date().toISOString().slice(0, 10);
    const before = await env.DB.prepare('SELECT days,last FROM users WHERE id=?').bind(u.id).first();
    let rewarded = 0, streakBonus = 0;

    // İlk ID bağlantısı gün içinde yapıldıysa eski Klima cüzdanına zaten yazılmış
    // günlük ödülü ikinci kez verme. Banka isteği başarılı olup Klima istatistiği
    // yazılamadıysa last hâlâ eski kalır; aynı sabit ref ile güvenle tekrar denenir.
    if (!before || String(before.last || '') !== day) {
      const daily = await bankService(env, identity, '/api/ext/crystal/reward', {
        source: 'mikroklima_daily', day, ref: 'mkd_' + a.uid.slice(4) + '_' + day.replace(/-/g, ''), qty: Number(CFG.daily) * 10000
      });
      if (!daily.ok) return { ok: false, status: daily.status || 503, error: daily.error || 'Günlük kristal Banka\'ya yazılamadı.', code: daily.code || 'bank_reward_pending' };

      const changed = await env.DB.prepare(`UPDATE users SET earned=earned+?,days=days+1,last=?,first=CASE WHEN first='' THEN ? ELSE first END
        WHERE id=? AND last<?`).bind(CFG.daily, day, day, u.id, day).run();
      if (changed.meta.changes) {
        rewarded = CFG.daily;
        await addLog(env, u.id, 'daily_bank', CFG.daily, day);
        streakBonus = await climateStreakStep(env, a, identity, u.id, day, Number(before && before.days || 0), hint);
      }
    }

    if (!rewarded) {
      const row = await env.DB.prepare('SELECT n,best,shield,paid,last FROM streak WHERE uid=?').bind(u.id).first();
      if (row) {
        const settled = await settleClimateStreak(env, a, identity, u.id, row);
        if (settled.credited) streakBonus = CFG.streakBonus;
      }
    }
    return { ok: true, rewarded, streakBonus };
  }

  const climateDayNum = value => { const p = String(value).split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]) / 864e5; };
  async function settleClimateStreak(env, a, identity, siteId, row) {
    if (!row || Number(row.n) < Number(CFG.streakEvery) || Number(row.n) % Number(CFG.streakEvery) !== 0 || Number(row.n) <= Number(row.paid)) return { ok: true, row };
    const milestone = Number(row.n), day = String(row.last || (typeof c.today === 'function' ? c.today() : new Date().toISOString().slice(0, 10)));
    const paid = await bankService(env, identity, '/api/ext/crystal/reward', {
      source: 'mikroklima_streak', day, ref: 'mks_' + a.uid.slice(4) + '_' + milestone, qty: Number(CFG.streakBonus) * 10000
    });
    if (!paid.ok) return { ok: false, row };
    const marked = await env.DB.prepare('UPDATE streak SET paid=? WHERE uid=? AND n=? AND last=? AND paid<?')
      .bind(milestone, siteId, milestone, day, milestone).run();
    if (marked.meta.changes) {
      await env.DB.prepare('UPDATE users SET earned=earned+? WHERE id=?').bind(CFG.streakBonus, siteId).run();
      await addLog(env, siteId, 'streak_bank', CFG.streakBonus, String(milestone));
    }
    return { ok: true, row: { ...row, paid: milestone }, credited: !!marked.meta.changes };
  }

  async function climateStreakStep(env, a, identity, siteId, day, days0, hint) {
    const row = await env.DB.prepare('SELECT n,best,shield,paid,last FROM streak WHERE uid=?').bind(siteId).first();
    let old = row, newlySettled = 0;
    if (old) {
      const settled = await settleClimateStreak(env, a, identity, siteId, old);
      if (settled.ok) { old = settled.row; if (settled.credited) newlySettled = CFG.streakBonus; }
      else return newlySettled; // Banka geçiciyse seri ilerlemesi kaybolmasın; sonraki senkronizasyonda tekrar denenecek.
    }
    let st, bonus = false, event = '';
    if (!old && hint && typeof hint === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(hint.last)) && Math.abs(climateDayNum(String(hint.last)) - climateDayNum(day)) <= 1) {
      // Önceki cihazdaki seri devralınır; geçmiş günler için geriye dönük ödül verilmez.
      const cap = Math.max(1, days0 + 1), n = Math.max(1, Math.min(cap, Math.floor(+hint.n) || 1));
      st = { n, best: Math.max(n, Math.min(cap, Math.floor(+hint.best) || 0)), shield: 0, paid: Math.floor(n / CFG.streakEvery) * CFG.streakEvery, last: day };
    } else {
      const next = typeof c.streakNext === 'function'
        ? c.streakNext(old, day, CFG.streakEvery)
        : { st: { n: old ? old.n + 1 : 1, best: old ? Math.max(old.best, old.n + 1) : 1, shield: 0, paid: old ? old.paid : 0, last: day }, ev: 'up', bonus: false };
      st = next.st; bonus = !!next.bonus; event = next.ev;
      if (event === 'same') return newlySettled;
    }
    const previousPaid = old ? Number(old.paid || 0) : Number(st.paid || 0);
    if (bonus) st.paid = previousPaid; // önce milestone kaydı; Banka yatırınca settleClimateStreak paid alanını ilerletir.
    await env.DB.prepare(`INSERT INTO streak(uid,n,best,shield,paid,last) VALUES(?,?,?,?,?,?)
      ON CONFLICT(uid) DO UPDATE SET n=excluded.n,best=excluded.best,shield=excluded.shield,paid=excluded.paid,last=excluded.last`)
      .bind(siteId, st.n, st.best, st.shield, st.paid, st.last).run();
    if (bonus) {
      const settled = await settleClimateStreak(env, a, identity, siteId, st);
      if (settled.credited) return newlySettled + CFG.streakBonus;
    }
    return newlySettled;
  }

  async function climateIdContext(env, a, b) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Mikro-Klima ortak kristal bakiyesi için doğrulanmış FOREVYE ID gerekli.', 403, { code: 'id_email_unverified' });
    const u = await climateWalletForId(env, a, b);
    if (u instanceof Response) return u;
    const moved = await migrateClimateBalance(env, a, u, identity);
    if (!moved.ok) return fail(moved.error, moved.status || 503, { code: moved.code || 'bank_migration_pending', pending: true });
    return { identity, u };
  }

  async function climateIdSync(env, a, b) {
    const ctx = await climateIdContext(env, a, b);
    if (ctx instanceof Response) return ctx;
    const reward = await climateDailyReward(env, a, ctx.identity, ctx.u, b && b.hint);
    if (!reward.ok) return fail(reward.error, reward.status || 503, { code: reward.code || 'bank_reward_pending' });
    const bank = await bankService(env, ctx.identity, '/api/ext/crystal/account');
    if (!bank.ok) return fail(bank.error, bank.status, { code: bank.code || 'bank_unavailable' });
    const result = await state(env, ctx.u.id, reward);
    result.s.bal = Number(bank.data.crystals || 0);
    result.identity = { userId: a.uid, linked: true, crystalSource: 'nexus_bank' };
    result.bank = { linked: true, crystals: result.s.bal, qty: Number(bank.data.qty || 0), account: 'FOREVYE ID' };
    return json(result);
  }

  async function climateIdBuy(env, a, b) {
    const ctx = await climateIdContext(env, a, b);
    if (ctx instanceof Response) return ctx;
    const { identity, u } = ctx;
    await rlBump(env, 'mkbuy', a.uid);
    if ((await rlCount(env, 'mkbuy', a.uid)) > CFG.buyPer10m) return tooMany();
    const index = toInt(b.pack, 0, CFG.packs.length - 1), pk = index === null ? null : CFG.packs[index];
    if (!pk) return fail('Geçersiz paket.');
    const cam = String(b.cam || '').trim().slice(0, 60);
    if (cam.length < 3) return fail("Önce Astrophoto Cam ID'ni yaz.");
    const idem = String(b.idem || '');
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(idem)) return fail('İşlem anahtarı geçersiz.');
    await ensureClimateIdSchema(env);
    let old = await env.DB.prepare('SELECT * FROM mikroklima_bank_orders WHERE id_user_id=? AND idem=?').bind(a.uid, idem).first();
    if (old) {
      let previous; try { previous = JSON.parse(old.payload); } catch (_) { previous = null; }
      if (!previous || previous.packIndex !== index || previous.cam !== cam || Number(previous.cost) !== Number(pk.cost)) return fail('Bu işlem anahtarı farklı bir satın alımda kullanılmış.', 409);
      if (old.status === 'completed') {
        const bank = await bankService(env, identity, '/api/ext/crystal/account');
        if (!bank.ok) return fail(bank.error, bank.status, { code: bank.code || 'bank_unavailable' });
        const result = await state(env, u.id, {}); result.s.bal = Number(bank.data.crystals || 0);
        return json(Object.assign(result, { replayed: true, paymentSource: 'nexus_bank', req: previous }));
      }
    } else {
      const t = nowSec(), no = rndStr(6, AB), text = stamp();
      const payload = { no, packIndex: index, pack: pk.short, cost: pk.cost, cam, t: text };
      const ref = 'mkp_' + a.uid.slice(4) + '_' + idem;
      await env.DB.prepare(`INSERT OR IGNORE INTO mikroklima_bank_orders(id_user_id,idem,site_id,ref,payload,status,created_at)
        VALUES(?,?,?,?,?,'pending',?)`).bind(a.uid, idem, u.id, ref, JSON.stringify(payload), t).run();
      old = await env.DB.prepare('SELECT * FROM mikroklima_bank_orders WHERE id_user_id=? AND idem=?').bind(a.uid, idem).first();
    }
    let payload; try { payload = JSON.parse(old.payload); } catch (_) { return fail('Satın alma kaydı okunamadı.', 500); }
    const charge = await bankService(env, identity, '/api/ext/crystal/spend', {
      source: 'mikroklima_pack', ref: old.ref, qty: Number(pk.cost) * 10000
    });
    if (!charge.ok) return fail(charge.error, charge.status, { code: charge.code || 'bank_payment_failed' });
    const t = nowSec();
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO reqs(no,uid,pack,cost,cam,t,created)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mikroklima_bank_orders WHERE id_user_id=? AND idem=? AND status='pending')`)
        .bind(payload.no, u.id, pk.short, pk.cost, cam, payload.t, t, a.uid, idem),
      env.DB.prepare(`UPDATE users SET spent=spent+?,cam=?,pending=? WHERE id=?
        AND EXISTS(SELECT 1 FROM mikroklima_bank_orders WHERE id_user_id=? AND idem=? AND status='pending')`)
        .bind(pk.cost, cam, payload.no, u.id, a.uid, idem),
      env.DB.prepare(`UPDATE mikroklima_bank_orders SET status='completed'
        WHERE id_user_id=? AND idem=? AND status='pending'
          AND EXISTS(SELECT 1 FROM reqs WHERE no=? AND uid=?)`)
        .bind(a.uid, idem, payload.no, u.id),
      env.DB.prepare(`INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'buy_bank', 0, ?, ?
        WHERE EXISTS(SELECT 1 FROM mikroklima_bank_orders WHERE id_user_id=? AND idem=? AND status='completed')
          AND NOT EXISTS(SELECT 1 FROM log WHERE uid=? AND kind='buy_bank' AND ref=?)`)
        .bind(u.id, payload.no, stamp(), a.uid, idem, u.id, payload.no)
    ]);
    const saved = await env.DB.prepare('SELECT status,payload FROM mikroklima_bank_orders WHERE id_user_id=? AND idem=?').bind(a.uid, idem).first();
    if (!saved || saved.status !== 'completed') return fail('Banka ödemesi işlendi ancak Klima talep kaydı beklemede. Aynı işlem anahtarıyla tekrar dene.', 503, { code: 'pack_order_pending' });
    const bank = await bankService(env, identity, '/api/ext/crystal/account');
    if (!bank.ok) return fail(bank.error, bank.status, { code: bank.code || 'bank_unavailable' });
    const result = await state(env, u.id, { req: payload });
    result.s.bal = Number(bank.data.crystals || charge.data.crystals || 0);
    result.paymentSource = 'nexus_bank';
    result.order = payload;
    return json(result, 201);
  }

  async function climateIdRedeem(env, a, b) {
    const ctx = await climateIdContext(env, a, b);
    if (ctx instanceof Response) return ctx;
    const { identity, u } = ctx;
    await rlBump(env, 'mkredeem', a.uid);
    if ((await rlCount(env, 'mkredeem', a.uid)) > CFG.redeemPer10m) return tooMany();
    const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-Z2-9]{13}$/.test(code)) return fail('Kod XXXX-XXXX-XXXXX biçiminde (13 harf/rakam).');
    const row = await env.DB.prepare('SELECT code,to_id,n,used_at FROM codes WHERE code=?').bind(code).first();
    if (!row || row.to_id !== u.id) return fail("Kod geçersiz ya da bu Klima hesabına ait değil.");
    if (row.used_at) return fail('Bu kod daha önce kullanılmış.');
    const ref = 'mkx_' + a.uid.slice(4) + '_gift_' + code;
    const moved = await bankService(env, identity, '/api/ext/crystal/deposit', {
      source: 'mikroklima_gift', ref, qty: Number(row.n) * 10000
    });
    if (!moved.ok) return fail(moved.error, moved.status, { code: moved.code || 'bank_deposit_pending' });
    const used = await env.DB.prepare('UPDATE codes SET used_at=? WHERE code=? AND to_id=? AND used_at IS NULL')
      .bind(nowSec(), code, u.id).run();
    if (used.meta.changes) {
      await env.DB.prepare('UPDATE users SET gift=gift+? WHERE id=?').bind(Number(row.n), u.id).run();
      await addLog(env, u.id, 'redeem_bank', Number(row.n), code);
    }
    const bank = await bankService(env, identity, '/api/ext/crystal/account');
    const result = await state(env, u.id, { added: used.meta.changes ? Number(row.n) : 0 });
    result.s.bal = Number(bank.ok ? bank.data.crystals : moved.data.crystals || 0);
    result.paymentSource = 'nexus_bank';
    return json(result);
  }

  async function climateIdMailDone(env, a, b) {
    const ctx = await climateIdContext(env, a, b);
    if (ctx instanceof Response) return ctx;
    const bank = await bankService(env, ctx.identity, '/api/ext/crystal/account');
    if (!bank.ok) return fail(bank.error, bank.status || 503, { code: bank.code || 'bank_unavailable' });
    await env.DB.prepare("UPDATE users SET pending='' WHERE id=?").bind(ctx.u.id).run();
    const result = await state(env, ctx.u.id, {});
    result.s.bal = Number(bank.data.crystals || 0);
    result.paymentSource = 'nexus_bank';
    return json(result);
  }

  async function climateIdAdminAdd(req, env, a, b) {
    if (typeof c.isAdmin !== 'function' || !(await c.isAdmin(req, env))) return fail('Yönetici anahtarı yanlış.', 403);
    const to = String(b.to || '').replace(/\D/g, ''), n = toInt(b.n, 1, 100000), idem = String(b.idem || '');
    if (!/^\d{8}$/.test(to)) return fail('8 haneli bir Mikro-Klima Site ID yaz.');
    if (n === null) return fail('1 ile 100000 arasında bir sayı yaz.');
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(idem)) return fail('İşlem anahtarı geçersiz.');
    await ensureClimateIdSchema(env);
    const link = await env.DB.prepare('SELECT id_user_id FROM mikroklima_id_wallets WHERE site_id=?').bind(to).first();
    if (!link) return fail('Bu Klima hesabı henüz FOREVYE ID ve Banka bakiyesine bağlanmamış.', 409);
    const identity = await idIdentity(env, link.id_user_id, true);
    if (!identity) return fail('Hedef FOREVYE ID e-posta doğrulaması gerekli.', 403);
    let credit = await env.DB.prepare('SELECT * FROM mikroklima_admin_credits WHERE id_user_id=? AND idem=?').bind(identity.id, idem).first();
    if (credit && (credit.site_id !== to || Number(credit.crystals) !== n)) return fail('Bu işlem anahtarı farklı bir kredi için kullanılmış.', 409);
    if (!credit) {
      const ref = 'mkx_' + identity.id.slice(4) + '_admin_' + idem;
      await env.DB.prepare(`INSERT OR IGNORE INTO mikroklima_admin_credits(id_user_id,idem,site_id,ref,crystals,status,created_at)
        VALUES(?,?,?,?,?,'pending',?)`).bind(identity.id, idem, to, ref, n, nowSec()).run();
      credit = await env.DB.prepare('SELECT * FROM mikroklima_admin_credits WHERE id_user_id=? AND idem=?').bind(identity.id, idem).first();
    }
    if (credit.status !== 'completed') {
      const moved = await bankService(env, identity, '/api/ext/crystal/deposit', {
        source: 'mikroklima_admin', ref: credit.ref, qty: n * 10000
      });
      if (!moved.ok) return fail(moved.error, moved.status, { code: moved.code || 'bank_credit_pending' });
      await env.DB.batch([
        env.DB.prepare(`UPDATE users SET gift=gift+? WHERE id=? AND EXISTS(SELECT 1 FROM mikroklima_admin_credits WHERE id_user_id=? AND idem=? AND status='pending')`)
          .bind(n, to, identity.id, idem),
        env.DB.prepare(`UPDATE mikroklima_admin_credits SET status='completed'
          WHERE id_user_id=? AND idem=? AND status='pending' AND EXISTS(SELECT 1 FROM users WHERE id=? )`)
          .bind(identity.id, idem, to),
        env.DB.prepare(`INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'admin_add_bank', ?, ?, ?
          WHERE EXISTS(SELECT 1 FROM mikroklima_admin_credits WHERE id_user_id=? AND idem=? AND status='completed')
            AND NOT EXISTS(SELECT 1 FROM log WHERE uid=? AND kind='admin_add_bank' AND ref=?)`)
          .bind(to, n, idem, stamp(), identity.id, idem, to, idem)
      ]);
    }
    const bank = await bankService(env, identity, '/api/ext/crystal/account');
    if (!bank.ok) return fail(bank.error, bank.status || 503, { code: bank.code || 'bank_unavailable' });
    return json({ ok: 1, to, n, bal: Number(bank.data.crystals || 0), paymentSource: 'nexus_bank' });
  }

  async function climateIdAdmin(req, env, a, b, kind) {
    if (kind === 'add') return climateIdAdminAdd(req, env, a, b);
    if (typeof c.isAdmin !== 'function' || !(await c.isAdmin(req, env))) return fail('Yönetici anahtarı yanlış.', 403);
    if (kind === 'gift') return typeof c.adminGift === 'function' ? c.adminGift(env, b) : fail('Hediye kodu yönetimi kullanılamıyor.', 503);
    if (kind === 'verify') return typeof c.adminVerify === 'function' ? c.adminVerify(env, b) : fail('Talep doğrulama kullanılamıyor.', 503);
    if (kind === 'done') return typeof c.adminDone === 'function' ? c.adminDone(env, b) : fail('Talep güncelleme kullanılamıyor.', 503);
    return fail('Bulunamadı.', 404);
  }

  // Nexus Pass satın alımları Nexus Bank'ın merkezi kristal bakiyesinden yapılır.
  // Kimlik bilgisi yalnızca doğrulanmış FOREVYE ID oturumundan alınır; istemci user_id seçemez.
  async function idPassService(env, identity, path, extra = {}) {
    if (!identity || !identity.emailVerified) {
      return fail('Nexus Pass için FOREVYE ID e-posta doğrulaması gerekli.', 403, { code: 'id_email_unverified' });
    }
    if (!env.NEXUS_SECRET || env.NEXUS_SECRET.length < 16) {
      return fail('Nexus Bank servis anahtarı sunucuda ayarlı değil.', 503, { code: 'pass_service_unavailable' });
    }
    const base = String(env.NEXUS_BANK_API_URL || '').replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) {
      return fail('Nexus Bank API adresi geçersiz.', 503, { code: 'pass_service_unavailable' });
    }
    const raw = JSON.stringify({ ...extra, id_user_id: identity.id, email: identity.email, email_verified: true });
    const ts = String(Date.now());
    const signature = await serviceHmac(env.NEXUS_SECRET, ts + '.' + raw);
    let response;
    try {
      response = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nx-timestamp': ts, 'x-nx-signature': signature },
        body: raw, cache: 'no-store', signal: AbortSignal.timeout(10000)
      });
    } catch (_) {
      return fail('Nexus Pass sunucusuna ulaşılamadı. Bağlantıyı kontrol edip tekrar dene.', 503, { code: 'pass_upstream_unavailable' });
    }
    const data = await response.json().catch(() => ({}));
    // 200 + {ok:false,code:...} iş yanıtları (yetersiz bakiye vb.) korunur.
    return json(data, response.status);
  }

  async function idPass(env, a, b, path) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Nexus Pass için FOREVYE ID e-posta doğrulaması gerekli.', 403, { code: 'id_email_unverified' });
    if (path === '/api/ext/pass/state' || path === '/api/ext/pass/purchases') {
      const syncResponse = await idSubscriptionApi(new Request('https://internal.local/api/subscriptions/state', { method: 'POST' }), env, a, b || {}, '/api/subscriptions/state');
      if (!syncResponse.ok) return syncResponse;
      const syncPayload = await syncResponse.json().catch(() => ({}));
      if (syncPayload.legacyPassSync && !syncPayload.legacyPassSync.ok) {
        return fail('Eski üyelik kaydı şu anda Nexus Pass ile eşitlenemedi. Üyeliğin silinmedi; sayfayı yenileyerek güvenli aktarımı tekrar deneyebilirsin.', 503,
          { code: 'legacy_pass_sync_pending', retryable: true });
      }
    }
    return idPassService(env, identity, path, b || {});
  }

  async function idSync(env, a, b) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Abonelik satın almak için doğrulanmış FOREVYE ID e-posta adresi gerekli.', 403, { code: 'id_email_unverified' });
    const u = await walletForId(env, a, b);
    if (u instanceof Response) return u;
    // Eski cüzdanda kalan kristal, bir defa Banka'ya taşınır; sonrasında Pass yalnızca Banka bakiyesini okur.
    const moved = await migrateLegacyCrystalBalance(env, a, u, identity);
    if (!moved.ok) return fail(moved.error, moved.status || 503, { code: 'bank_migration_pending' });
    const bank = await bankService(env, identity, '/api/ext/crystal/account');
    if (!bank.ok) return fail(bank.error, bank.status, { code: bank.code || 'bank_unavailable' });
    const result = await state(env, u.id, {});
    result.s.bal = Number(bank.data.crystals || 0);
    result.identity = { userId: a.uid, linked: true, crystalSource: 'nexus_bank' };
    result.bank = { linked: true, crystals: result.s.bal, qty: Number(bank.data.qty || 0) };
    return json(result);
  }

  async function idCrystalState(env, a, b) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Banka kristalleri için FOREVYE ID e-posta doğrulaması gerekli.', 403, { code: 'id_email_unverified' });
    const result = await bankService(env, identity, '/api/ext/crystal/account');
    if (!result.ok) return fail(result.error, result.status, { code: result.code || 'bank_unavailable' });
    return json({ ok: true, bank: { linked: true, qty: Number(result.data.qty || 0), crystals: Number(result.data.crystals || 0) } });
  }

  async function idCrystalTransfer(env, a, b) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Banka aktarımı için FOREVYE ID e-posta doğrulaması gerekli.', 403, { code: 'id_email_unverified' });
    const u = await walletForId(env, a, b);
    if (u instanceof Response) return u;
    await ensureIdWalletSchema(env);
    const crystalsRaw = String(b.crystals == null ? '' : b.crystals).trim();
    if (!/^\d{1,7}$/.test(crystalsRaw)) return fail('Aktarılacak miktar tam sayı kristal olmalı.');
    const crystals = Number(crystalsRaw);
    if (!Number.isSafeInteger(crystals) || crystals < 1 || crystals > 1000000) return fail('Tek seferde 1–1.000.000 kristal aktarılabilir.');
    const idem = String(b.idem || '');
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(idem)) return fail('İşlem anahtarı geçersiz.');
    const qty = crystals * 10000;
    const ref = 'mkx_' + a.uid.slice(4) + '_' + idem;
    let transfer = await env.DB.prepare('SELECT * FROM crystal_bank_transfers WHERE uid=? AND idem=?').bind(a.uid, idem).first();
    if (transfer && (transfer.crystals !== crystals || transfer.qty !== qty || transfer.id_user_id !== a.uid)) {
      return fail('Bu işlem anahtarı farklı tutarla kullanılmış.', 409);
    }
    if (!transfer) {
      const t = nowSec();
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET bal=bal-?,spent=spent+? WHERE id=? AND bal>=?').bind(crystals, crystals, u.id, crystals),
        env.DB.prepare(`INSERT INTO crystal_bank_transfers(ref,uid,id_user_id,site_id,idem,crystals,qty,status,created_at,updated_at)
          SELECT ?,?,?,?,?,?,?,'pending',?,? WHERE changes()=1`)
          .bind(ref, a.uid, a.uid, u.id, idem, crystals, qty, t, t),
        env.DB.prepare(`INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'bank_transfer', ?, ?, ?
          WHERE EXISTS(SELECT 1 FROM crystal_bank_transfers WHERE ref=?)`)
          .bind(u.id, -crystals, ref, stamp(), ref)
      ]);
      transfer = await env.DB.prepare('SELECT * FROM crystal_bank_transfers WHERE uid=? AND idem=?').bind(a.uid, idem).first();
      if (!transfer) return fail('Kristal bakiyesi yetersiz.', 400, await state(env, u.id));
    }
    if (transfer.status === 'completed') {
      const bank = await bankService(env, identity, '/api/ext/crystal/account');
      const fresh = await state(env, u.id);
      return json({ ok: true, repeated: true, transferred: crystals, s: fresh.s, bank: bank.ok ? { crystals: bank.data.crystals, qty: bank.data.qty } : null, reference: ref });
    }
    if (transfer.status === 'refunded') return fail('Bu aktarım reddedildi ve kristallerin cüzdanına iade edildi. Yeni işlem başlatabilirsin.', 409);

    const result = await bankService(env, identity, '/api/ext/crystal/deposit', { source: 'mikroklima_wallet', ref: transfer.ref, qty: transfer.qty });
    if (!result.ok) {
      if (result.status >= 400 && result.status < 500 && result.status !== 408 && result.status !== 429) {
        const t = nowSec();
        await env.DB.batch([
          env.DB.prepare("UPDATE crystal_bank_transfers SET status='refunded',updated_at=? WHERE ref=? AND status='pending'").bind(t, transfer.ref),
          env.DB.prepare('UPDATE users SET bal=bal+?,spent=MAX(0,spent-?) WHERE id=? AND changes()=1').bind(crystals, crystals, u.id),
          env.DB.prepare("INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'bank_transfer_refund', ?, ?, ? WHERE changes()=1").bind(u.id, crystals, transfer.ref, stamp())
        ]);
        return fail('Banka aktarımı kabul etmedi: ' + result.error + ' Kristaller cüzdanına iade edildi.', result.status, { code: result.code || 'bank_rejected' });
      }
      await env.DB.prepare('UPDATE crystal_bank_transfers SET updated_at=? WHERE ref=? AND status=\'pending\'').bind(nowSec(), transfer.ref).run();
      return fail(result.error + ' Aktarım beklemede; aynı miktarla tekrar deneyebilirsin.', 503, { code: 'transfer_pending', pending: true, reference: ref, crystals });
    }
    await env.DB.prepare("UPDATE crystal_bank_transfers SET status='completed',updated_at=? WHERE ref=? AND status='pending'").bind(nowSec(), transfer.ref).run();
    const fresh = await state(env, u.id);
    return json({ ok: true, repeated: false, transferred: crystals, s: fresh.s,
      bank: { crystals: Number(result.data.crystals || 0), qty: Number(result.data.balanceQty || 0) }, reference: ref });
  }

  async function migrateLegacyPasses(env, u) {
    // Eski Site ID tabanlı satın alımlar kaybolmasın: mevcut kodlar aynı aboneliğin
    // paylaşılabilir kodu olarak korunur; bekleyen (henüz kullanılmamış) satın alımın
    // süresi ID hesabına ilk geçişte başlatılır.
    const now = nowSec();
    const kinds = [
      { table: 'passes', kind: 'mantar', app: 'mantarpano', product: r => 'mantar-' + r.tier, tier: r => r.tier },
      { table: 'zpasses', kind: 'zaman', app: 'zamanlayici', product: r => 'timer-' + r.tier + '-' + r.days, tier: r => r.tier }
    ];
    for (const spec of kinds) {
      const rows = (await env.DB.prepare(`SELECT code,tier,days,cost,created,used_at,exp FROM ${spec.table} WHERE uid=? ORDER BY created ASC`).bind(u.id).all()).results || [];
      for (const row of rows) {
        const productId = spec.product(row), idem = 'legacy_' + spec.kind + '_' + row.code;
        const prior = await env.DB.prepare('SELECT id FROM subscription_orders WHERE uid=? AND idem=?').bind(u.id, idem).first();
        if (prior) continue;
        const days = Number(row.days);
        if (!Number.isInteger(days) || days < 1 || days > 3650) continue;
        const existing = await env.DB.prepare('SELECT expires_at FROM subscriptions WHERE uid=? AND product_id=?').bind(u.id, productId).first();
        let startsAt = Number(row.used_at || 0), expiresAt = Number(row.exp || 0);
        if (!startsAt) {
          startsAt = Math.max(now, Number(existing && existing.expires_at || 0));
          expiresAt = startsAt + days * 86400;
          await env.DB.prepare(`UPDATE ${spec.table} SET used_at=?,exp=? WHERE code=? AND uid=? AND used_at IS NULL`)
            .bind(startsAt, expiresAt, row.code, u.id).run();
        }
        if (!expiresAt) continue;
        if (expiresAt <= now && (!existing || Number(existing.expires_at) <= now)) continue;
        const purchaseId = 'LEG_' + spec.kind + '_' + row.code;
        const t = Number(row.created || now);
        await env.DB.batch([
          env.DB.prepare(`INSERT OR IGNORE INTO subscription_orders(id,uid,product_id,periods,cost,idem,created_at) VALUES(?,?,?,1,?,?,?)`)
            .bind(purchaseId, u.id, productId, Math.max(0, Number(row.cost || 0)), idem, t),
          env.DB.prepare(`INSERT INTO subscriptions(id,uid,product_id,app,tier,name,unit_cost,duration_sec,starts_at,expires_at,auto_renew,status,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?)
            ON CONFLICT(uid,product_id) DO UPDATE SET
              starts_at=MIN(subscriptions.starts_at,excluded.starts_at),
              expires_at=MAX(subscriptions.expires_at,excluded.expires_at),
              status=CASE WHEN MAX(subscriptions.expires_at,excluded.expires_at)>? THEN 'active' ELSE 'expired' END,
              updated_at=excluded.updated_at`)
            .bind(purchaseId, u.id, productId, spec.app, spec.tier(row), spec.kind === 'mantar' ? 'Mantar Pano ' + row.tier : 'Zamanlayıcı ' + row.tier + ' · ' + days + ' gün',
              Math.max(0, Number(row.cost || 0)), days * 86400, startsAt, expiresAt, expiresAt > now ? 'active' : 'expired', now, now),
          env.DB.prepare(`INSERT OR IGNORE INTO npass_share_codes(uid,product_id,kind,code,expires_at,created_at)
            SELECT ?,?,?,?,?,? WHERE ?>? AND EXISTS(SELECT 1 FROM subscriptions WHERE uid=? AND product_id=? AND status='active' AND expires_at>?)`)
            .bind(u.id, productId, spec.kind, row.code, expiresAt, t, expiresAt, now, u.id, productId, now)
        ]);
      }
    }
  }

  async function syncLegacySubscriptionsToBank(env, a, u, identity) {
    // Legacy subscription rows are mirrored to Nexus Pass without charging again.
    // KRS amounts remain labeled KRS and are never converted to FN.
    const subs = (await env.DB.prepare(`SELECT s.product_id,s.app,s.tier,s.name,s.unit_cost,s.duration_sec,
        s.starts_at,s.expires_at,s.status,s.updated_at,
        CASE WHEN COUNT(o.id)>0 THEN COALESCE(SUM(o.cost),0) ELSE MAX(s.unit_cost,0) END AS legacy_price,COUNT(o.id) AS orders_count,
        COALESCE(MIN(o.created_at),s.starts_at) AS first_order_at
      FROM subscriptions s LEFT JOIN subscription_orders o
        ON o.uid=s.uid AND o.product_id=s.product_id
      WHERE s.uid=? GROUP BY s.uid,s.product_id`)
      .bind(u.id).all()).results || [];
    if (!subs.length) return { ok: true, imported: 0, purchases: 0 };
    const records = [];
    const appLabel = value => ({ mantarpano: 'Mantar Pano', zamanlayici: 'Zamanlayıcı', 'retro-camera': 'Retro Camera' }[String(value)] || String(value || 'FOREVYE uygulaması'));
    const secMs = value => Math.max(0, Math.floor(Number(value || 0))) * 1000;
    for (const row of subs) {
      const productId = String(row.product_id || '').slice(0, 80);
      const app = appLabel(row.app);
      const name = String(row.name || (app + ' ' + String(row.tier || 'üyelik'))).slice(0, 140);
      const starts = Math.max(0, Math.floor(Number(row.starts_at || 0)));
      const expires = Math.max(0, Math.floor(Number(row.expires_at || 0)));
      if (!productId || !starts || expires <= starts) continue;
      const status = String(row.status) === 'cancelled' ? 'cancelled' : (expires > nowSec() ? 'active' : 'expired');
      records.push({ record_type: 'entitlement', source_system: 'microklima_subscriptions',
        source_ref: String(u.id) + ':' + productId, product_id: productId, app, name,
        legacy_price: Math.max(0, Math.floor(Number(row.legacy_price || 0))), currency: 'KRS',
        duration_sec: Math.min(315360000, expires - starts), starts_at: secMs(starts), expires_at: secMs(expires),
        created_at: secMs(row.first_order_at || starts), orders_count: Math.max(1, Number(row.orders_count || 0)), status });
      const orders = (await env.DB.prepare(`SELECT id,periods,cost,created_at FROM subscription_orders
        WHERE uid=? AND product_id=? ORDER BY created_at ASC,id ASC LIMIT 100`)
        .bind(u.id, row.product_id).all()).results || [];
      for (const order of orders) {
        const periods = Math.max(1, Math.min(1000, Math.floor(Number(order.periods || 1))));
        records.push({ record_type: 'purchase', source_system: 'microklima_subscription_orders',
          source_ref: String(u.id) + ':' + String(order.id), product_id: productId, app, name,
          legacy_price: Math.max(0, Math.floor(Number(order.cost || 0))), currency: 'KRS',
          duration_sec: Math.min(315360000, Math.floor(Number(row.duration_sec || 0)) * periods),
          starts_at: 0, expires_at: 0, created_at: secMs(order.created_at || row.first_order_at || starts),
          orders_count: 1, status: 'success' });
      }
    }
    let imported = 0, purchases = 0;
    // Keep the signed bridge payload below its 12 KB request cap.
    for (let i = 0; i < records.length; i += 15) {
      const chunk = records.slice(i, i + 15);
      const result = await bankService(env, identity, '/api/ext/pass/import-legacy', { records: chunk });
      if (!result.ok || result.data?.ok !== true) return { ok: false, status: result.status || 503,
        error: result.error || 'Eski üyelikler Nexus Pass geçmişine aktarılamadı.' };
      imported += Number(result.data.imported || 0);
      purchases += chunk.filter(x => x.record_type === 'purchase').length;
    }
    return { ok: true, imported, purchases };
  }

  async function astcamEntitlement(env, a, b) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('AstCam için doğrulanmış FOREVYE ID e-posta adresi gerekli.', 403, { code: 'id_email_unverified' });
    const user = await env.DB.prepare('SELECT created,verified FROM id_users WHERE id=?').bind(a.uid).first();
    if (!user || !user.verified) return fail('AstCam için doğrulanmış FOREVYE ID e-posta adresi gerekli.', 403, { code: 'id_email_unverified' });
    const iid = String(b.iid || '');
    if (!/^[A-Za-z0-9-]{16,64}$/.test(iid)) return fail('Kurulum kimliği geçersiz.', 400, { code: 'invalid_installation_id' });

    // Şema hazırlanır fakat burada cüzdan açılmaz ve Nexus Banka'ya istek gönderilmez.
    await ensureIdWalletSchema(env);
    await ensureSubscriptions(env);
    const now = nowSec(), cfg = CFG.astcam;
    const trialEnd = Math.floor(Number(user.created) / 1000) + cfg.trialDays * 86400;
    const link = await env.DB.prepare('SELECT site_id FROM np_links WHERE uid=?').bind(a.uid).first();
    const sub = link ? await env.DB.prepare("SELECT expires_at FROM subscriptions WHERE uid=? AND product_id='astcam-pro-1' AND status='active'").bind(link.site_id).first() : null;
    const subEnd = sub ? Number(sub.expires_at) || 0 : 0;
    const until = Math.max(trialEnd, subEnd);
    const base = { ok: true, serverTime: now, trialEnd, subEnd, until, pricePerDay: cfg.dayCost };
    if (until <= now) return json({ ...base, state: 'expired' });

    const state = subEnd > now ? 'active' : 'trial';
    const validUntil = Math.min(until, now + cfg.graceDays * 86400);
    let token;
    try {
      token = await signAstcam(env, {
        app: 'astcam', uid: a.uid, iid, st: state,
        exp: until * 1000, vu: validUntil * 1000, iat: now * 1000
      });
    } catch (_) {
      return fail('AstCam yetki imza anahtarı sunucuda ayarlanmamış veya geçersiz.', 503, { code: 'astcam_signing_unavailable' });
    }
    return json({ ...base, state, validUntil, token });
  }

  async function idSubscriptionApi(req, env, a, b, path, appId = null) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Nexus Pass için doğrulanmış FOREVYE ID gerekli.', 403, { code: 'id_email_unverified' });
    const u = await walletForId(env, a, b);
    if (u instanceof Response) return u;
    const moved = await migrateLegacyCrystalBalance(env, a, u, identity);
    if (!moved.ok) return fail(moved.error, moved.status || 503, { code: 'bank_migration_pending' });
    const bank = await bankService(env, identity, '/api/ext/crystal/account');
    if (!bank.ok) return fail(bank.error, bank.status, { code: bank.code || 'bank_unavailable' });
    const bankBalance = Number(bank.data.crystals || 0);
    const prepared = await subscriptionApi(req, env, u, '/api/subscriptions/state', {}, { balance: bankBalance, bankOnly: true, appId });
    if (!prepared.ok) return prepared;
    await ensureIdWalletSchema(env);
    await migrateLegacyPasses(env, u);
    // Mirror historic KRS rights and order history into the central Pass account.
    // Failure is recorded in the response and retried on the next read; it never
    // rolls back an already completed local/bank payment or charges the user again.
    const legacyPassSync = await syncLegacySubscriptionsToBank(env, a, u, identity);
    // Eski ID aboneliklerinin yerel wallet.bal üzerinden otomatik tahsilat yapmasını kapat.
    await env.DB.prepare("UPDATE subscriptions SET auto_renew=0,updated_at=? WHERE uid=? AND auto_renew<>0")
      .bind(nowSec(), u.id).run();
    if (path === '/api/subscriptions/auto-renew' && b && b.enabled === true) {
      return fail('Eski KRS aboneliklerinde otomatik yenileme kapalı. Süreyi uygulamanın üyelik ekranından elle uzatabilirsin.', 409, { code: 'bank_manual_renewal' });
    }
    const opts = { balance: bankBalance, bankOnly: true, appId };
    if (path === '/api/subscriptions/purchase') {
      opts.chargeBank = async ({ cost, idem }) => {
        const ref = 'nps_' + a.uid.slice(4) + '_sub_' + idem;
        return bankService(env, identity, '/api/ext/crystal/spend', {
          source: 'nexus_pass_subscription', ref, qty: cost * 10000
        });
      };
    }
    const response = await subscriptionApi(req, env, u, path, b, opts);
    const payload = await response.clone().json().catch(() => ({}));
    return json(Object.assign({}, payload, { legacyPassSync }), response.status);
  }

  async function idPackPurchase(env, a, b) {
    const identity = await idIdentity(env, a.uid, true);
    if (!identity) return fail('Astrophoto Cam satın alımı için doğrulanmış FOREVYE ID gerekli.', 403, { code: 'id_email_unverified' });
    const u = await walletForId(env, a, b);
    if (u instanceof Response) return u;
    const moved = await migrateLegacyCrystalBalance(env, a, u, identity);
    if (!moved.ok) return fail(moved.error, moved.status || 503, { code: 'bank_migration_pending' });
    await rlBump(env, 'buy', u.id);
    if ((await rlCount(env, 'buy', u.id)) > CFG.buyPer10m) return tooMany();
    const packIndex = toInt(b.pack, 0, CFG.packs.length - 1);
    const pk = packIndex === null ? null : CFG.packs[packIndex];
    if (!pk) return fail('Geçersiz paket.');
    const cam = String(b.cam || '').trim().slice(0, 60);
    if (cam.length < 3) return fail("Önce Astrophoto Cam ID'ni yaz.");
    const idem = String(b.idem || '');
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(idem)) return fail('İşlem anahtarı geçersiz.');
    const old = await env.DB.prepare('SELECT kind,payload FROM npass_bank_orders WHERE uid=? AND idem=?').bind(a.uid, idem).first();
    if (old) {
      if (old.kind !== 'pack') return fail('İşlem anahtarı başka bir satın alımda kullanılmış.', 409);
      const bank = await bankService(env, identity, '/api/ext/crystal/account');
      if (!bank.ok) return fail(bank.error, bank.status, { code: bank.code || 'bank_unavailable' });
      const result = await state(env, u.id, {});
      result.s.bal = Number(bank.data.crystals || 0);
      const previous = JSON.parse(old.payload);
      if (previous.pack !== pk.short || Number(previous.cost) !== Number(pk.cost) || previous.cam !== cam) return fail('Bu işlem anahtarı farklı Astrophoto Cam bilgileriyle kullanılmış.', 409);
      return json(Object.assign(result, { replayed: true, paymentSource: 'nexus_bank', req: previous }));
    }
    const ref = 'nps_' + a.uid.slice(4) + '_pack_' + idem;
    const charged = await bankService(env, identity, '/api/ext/crystal/spend', {
      source: 'nexus_pass_pack', ref, qty: Number(pk.cost) * 10000
    });
    if (!charged.ok) return fail(charged.error, charged.status, { code: charged.code || 'bank_payment_failed' });
    const no = rndStr(6, AB), t = stamp(), created = nowSec();
    const payload = JSON.stringify({ no, pack: pk.short, cost: pk.cost, cam, t });
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO npass_bank_orders(uid,idem,kind,ref,payload,created_at)
        VALUES(?,?,'pack',?,?,?)`).bind(a.uid, idem, ref, payload, created),
      env.DB.prepare(`INSERT INTO reqs(no,uid,pack,cost,cam,t,created)
        SELECT ?,?,?,?,?,?,? WHERE changes()=1`).bind(no, u.id, pk.short, pk.cost, cam, t, created),
      env.DB.prepare(`UPDATE users SET cam=?,pending=? WHERE id=? AND EXISTS(SELECT 1 FROM reqs WHERE no=? AND uid=?)`)
        .bind(cam, no, u.id, no, u.id),
      env.DB.prepare(`INSERT INTO log(uid,kind,delta,ref,t) SELECT ?, 'buy_bank', 0, ?, ?
        WHERE EXISTS(SELECT 1 FROM reqs WHERE no=? AND uid=?)`).bind(u.id, no, t, no, u.id)
    ]);
    const saved = await env.DB.prepare('SELECT kind,payload FROM npass_bank_orders WHERE uid=? AND idem=?').bind(a.uid, idem).first();
    if (!saved || saved.kind !== 'pack') return fail('Ödeme Banka defterine işlendi ancak talep kaydı tamamlanamadı; aynı işlem anahtarıyla tekrar dene.', 503, { code: 'pack_order_pending' });
    const savedOrder = JSON.parse(saved.payload);
    if (savedOrder.pack !== pk.short || Number(savedOrder.cost) !== Number(pk.cost) || savedOrder.cam !== cam) return fail('Bu işlem anahtarı farklı Astrophoto Cam bilgileriyle kullanılmış.', 409);
    const result = await state(env, u.id, {});
    result.s.bal = Number(charged.data.crystals || 0);
    return json(Object.assign(result, { paymentSource: 'nexus_bank', order: savedOrder, req: savedOrder }), 201);
  }

  async function idShareCode(env, req, a, b) {
    const u = await walletForId(env, a, b);
    if (u instanceof Response) return u;
    const productId = String(b.product_id || '');
    const prepared = await idSubscriptionApi(req, env, a, b, '/api/subscriptions/state');
    if (prepared.status >= 400) return prepared;
    const sub = await env.DB.prepare(`SELECT * FROM subscriptions
      WHERE uid=? AND product_id=? AND status='active' AND expires_at>?`)
      .bind(u.id, productId, nowSec()).first();
    if (!sub) return fail('Bu ürüne ait aktif aboneliğin bulunamadı.', 404);
    const kind = sub.app === 'mantarpano' ? 'mantar' : sub.app === 'zamanlayici' ? 'zaman' : '';
    if (!kind) return fail('Bu uygulama için paylaşım kodu henüz desteklenmiyor.', 400);
    await ensureIdWalletSchema(env);
    let saved = await env.DB.prepare('SELECT code FROM npass_share_codes WHERE uid=? AND product_id=?').bind(u.id, productId).first();
    let code = saved && saved.code;
    const exp = Number(sub.expires_at), days = Math.max(1, Math.ceil((exp - nowSec()) / 86400)), t = nowSec();
    const table = kind === 'mantar' ? 'passes' : 'zpasses';
    if (!code) {
      for (let i = 0; i < 5 && !code; i++) {
        const candidate = rndStr(13, AB);
        try {
          await env.DB.batch([
            env.DB.prepare(`INSERT INTO ${table}(code,uid,tier,days,cost,t,created,used_at,exp,devs) VALUES(?,?,?,?,0,?,?,?,?, '')`)
              .bind(candidate, u.id, sub.tier, days, stamp(), t, t, exp),
            env.DB.prepare('INSERT INTO npass_share_codes(uid,product_id,kind,code,expires_at,created_at) VALUES(?,?,?,?,?,?)')
              .bind(u.id, productId, kind, candidate, exp, t)
          ]);
          code = candidate;
        } catch (_) {
          saved = await env.DB.prepare('SELECT code FROM npass_share_codes WHERE uid=? AND product_id=?').bind(u.id, productId).first();
          if (saved) code = saved.code;
        }
      }
      if (!code) return fail('Paylaşım kodu üretilemedi. Tekrar dene.', 500);
    }
    await env.DB.prepare(`UPDATE ${table} SET days=?,exp=?,used_at=COALESCE(used_at,?) WHERE code=? AND uid=?`).bind(days, exp, t, code, u.id).run();
    await env.DB.prepare('UPDATE npass_share_codes SET expires_at=? WHERE uid=? AND product_id=?').bind(exp, u.id, productId).run();
    return json({ ok: true, app: sub.app, name: sub.name, code, expiresAt: exp, maxDevices: kind === 'mantar' ? CFG.mantar.maxDevices : CFG.zaman.maxDevices });
  }

  const entOut = (e, p, snap) => ({ id: e.id, pid: e.pid, status: e.expires <= nowMs() ? 'expired' : 'active', starts: e.starts, expires: e.expires, purchaseId: e.purchase_id, product: p || null, snap: snap || null });
  const purOut = r => ({ id: r.id, pid: r.pid, app: r.app, name: r.name, price: r.price, dur: r.dur, status: r.status, at: r.at, ledger: r.ledger || undefined });

  async function me(env, u) {
    const bal = await env.DB.prepare('SELECT bal FROM users WHERE id=?').bind(u.id).first();
    const ents = (await env.DB.prepare('SELECT * FROM np_ents WHERE uid=? ORDER BY starts DESC LIMIT 100').bind(u.id).all()).results || [];
    const out = [];
    for (const e of ents) {
      const snap = await env.DB.prepare('SELECT * FROM np_purchases WHERE id=?').bind(e.purchase_id).first();
      out.push(entOut(e, prod(e.pid), snap ? purOut(snap) : null));
    }
    return json({ ok: 1, balance: bal ? bal.bal : 0, entitlements: out });
  }
  const products = () => json({ ok: 1, products: NP.products.filter(p => p.status === 'on') });
  const product = b => json({ ok: 1, product: prod(b.id) });
  async function purchases(env, u, b) {
    const page = toInt(b.page == null ? 0 : b.page, 0, NP.maxPage) ?? 0, size = NP.perPage;
    const rows = (await env.DB.prepare('SELECT * FROM np_purchases WHERE uid=? ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?').bind(u.id, size + 1, page * size).all()).results || [];
    return json({ ok: 1, items: rows.slice(0, size).map(purOut), more: rows.length > size });
  }

  async function purchase(env, u, b) {
    await rlBump(env, 'npbuy', u.id);
    if ((await rlCount(env, 'npbuy', u.id)) > CFG.buyPer10m) return tooMany();
    const idem = String(b.idem || '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(idem)) return fail('Geçersiz işlem anahtarı.');
    const old = await env.DB.prepare('SELECT * FROM np_purchases WHERE uid=? AND idem=?').bind(u.id, idem).first();
    if (old) return json({ ok: true, repeat: true, purchase: purOut(old) });
    const p = prod(b.pid), t = nowMs(), pid = String(b.pid || '').slice(0, 40);
    const failed = async (code, extra) => {
      const id = 'tx_' + rndStr(10, AB).toLowerCase();
      await env.DB.prepare("INSERT INTO np_purchases(id,uid,pid,app,name,price,dur,status,idem,at) VALUES(?,?,?,?,?,?,?,'failed',?,?)")
        .bind(id, u.id, pid, p ? p.app : '-', p ? p.name : '-', p ? p.price : 0, p ? p.dur : 0, 'f:' + id, t).run();
      return json(Object.assign({ ok: false, code }, extra || {}), 200);
    };
    if (!p || p.status !== 'on') return failed('unavailable');
    const act = await env.DB.prepare('SELECT 1 AS x FROM np_ents WHERE uid=? AND pid=? AND expires>?').bind(u.id, p.id, t).first();
    if (act) return failed('already_active');
    const bal = await env.DB.prepare('SELECT bal FROM users WHERE id=?').bind(u.id).first();
    // bakiye kontrolü ve düşüm tek atomik komutta
    const up = await env.DB.prepare('UPDATE users SET bal=bal-?, spent=spent+? WHERE id=? AND bal>=?').bind(p.price, p.price, u.id, p.price).run();
    if (!up.meta.changes) return failed('insufficient', { missing: p.price - (bal ? bal.bal : 0), balance: bal ? bal.bal : 0 });
    const id = 'tx_' + rndStr(10, AB).toLowerCase(), eid = 'ent_' + rndStr(10, AB).toLowerCase(), ledger = 'ldg_' + rndStr(10, AB).toLowerCase();
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO np_purchases(id,uid,pid,app,name,price,dur,status,idem,at,ledger) VALUES(?,?,?,?,?,?,?,'success',?,?,?)").bind(id, u.id, p.id, p.app, p.name, p.price, p.dur, idem, t, ledger),
        env.DB.prepare('INSERT INTO np_ents(id,uid,pid,starts,expires,purchase_id) VALUES(?,?,?,?,?,?)').bind(eid, u.id, p.id, t, t + p.dur * 1000, id),
        env.DB.prepare('INSERT INTO log(uid,kind,delta,ref,t) VALUES(?,?,?,?,?)').bind(u.id, 'npass', -p.price, p.id + ':' + id, stamp())
      ]);
    } catch (e) {   // yazılamadıysa (aynı idem yarışı dahil) kristali iade et
      await env.DB.prepare('UPDATE users SET bal=bal+?, spent=spent-? WHERE id=?').bind(p.price, p.price, u.id).run();
      const again = await env.DB.prepare('SELECT * FROM np_purchases WHERE uid=? AND idem=?').bind(u.id, idem).first();
      if (again) return json({ ok: true, repeat: true, purchase: purOut(again) });
      return fail('İşlem kaydedilemedi, kristalin iade edildi. Tekrar dene.', 500);
    }
    const pur = await env.DB.prepare('SELECT * FROM np_purchases WHERE id=?').bind(id).first();
    return json({ ok: true, purchase: purOut(pur), entitlement: { id: eid, pid: p.id, status: 'active', starts: t, expires: t + p.dur * 1000, purchaseId: id } });
  }

  /* Kimlik: ya doğrudan kristal hesabı (ID.ANAHTAR) ya da FOREVYE ID ile girişte uygulamaya özel jeton + bağlı kristal hesabı (np_links) */
  const PAIR = /^Bearer \d{8}\./;
  async function link(env, req, b, a) {
    await rlBump(env, 'nplink', a.uid);
    if ((await rlCount(env, 'nplink', a.uid)) > CFG.redeemPer10m) return tooMany();
    const m = /^(\d{8})\.([A-Za-z0-9_-]{20,64})$/.exec(String(b.hesap || '').trim());
    const su = m && await auth(new Request('https://x/', { headers: { Authorization: 'Bearer ' + m[1] + '.' + m[2] } }), env);
    if (!su) return fail('Kristal hesabı bilgisi geçersiz.', 400);
    if (await env.DB.prepare('SELECT 1 AS x FROM np_links WHERE uid=?').bind(a.uid).first()) return fail('Zaten bir kristal hesabı bağlı. Önce ayır.', 409);
    try { await env.DB.prepare('INSERT INTO np_links(uid,site_id,at) VALUES(?,?,?)').bind(a.uid, su.id, nowMs()).run(); }
    catch (e) { return fail('Bu kristal hesabı başka bir FOREVYE ID hesabına bağlı.', 409); }
    return json({ ok: 1, linked: true });
  }
  async function handle(path, req, env, b) {
    if (path === '/api/npass/products') return products();
    if (path === '/api/npass/product') return product(b);
    // Asfalt Rüzgârı: tarayıcı yalnızca Mikro-Klima Worker'ına kendi app-scoped
    // FOREVYE ID jetonuyla gelir. Nexus Banka'ya geçiş bu Worker'dan NEXUS_SECRET
    // ile HMAC imzalı sunucudan-sunucuya yapılır; banka adresi tarayıcıya açılmaz.
    if (path.startsWith('/api/asfalt-ruzgari/id/game/')) {
      const a = await c.appAuth(env, req, 'asfalt-ruzgari');
      if (!a) return fail('FOREVYE ID Asfalt Rüzgârı oturumu geçersiz veya süresi dolmuş.', 401, { code: 'id_session_required' });
      const identity = await idIdentity(env, a.uid, true);
      if (!identity) return fail('Banka işlemi için doğrulanmış FOREVYE ID e-postası gerekli.', 403, { code: 'id_email_unverified' });

      if (path === '/api/asfalt-ruzgari/id/game/state') {
        const result = await bankService(env, identity, '/api/ext/game/account');
        if (!result.ok) return fail(result.error || 'Banka bakiyesi alınamadı.', result.status || 503, { code: result.code || 'bank_unavailable' });
        return json({ ok: true, fn: Number(result.data.fn) || 0, rate: Number(result.data.rate) || 1 });
      }

      if (path === '/api/asfalt-ruzgari/id/game/convert') {
        const fn = Number(b.fn), idem = String(b.idem || '');
        if (!Number.isSafeInteger(fn) || fn < 1 || fn > 10000) return fail('Dönüştürülecek FN miktarı 1–10000 arasında olmalı.', 400, { code: 'invalid_fn' });
        if (!/^[A-Za-z0-9_-]{16,64}$/.test(idem)) return fail('İşlem anahtarı geçersiz.', 400, { code: 'invalid_idem' });
        // Aynı kullanıcı + aynı istemci işlem anahtarı her tekrar denemesinde aynı
        // banka referansını üretir; ağ kopması çift harcamaya yol açmaz.
        const ref = 'gld_' + (await c.sha256hex('asfalt-ruzgari:' + a.uid + ':' + idem)).slice(0, 40);
        const result = await bankService(env, identity, '/api/ext/game/convert', { fn, ref });
        if (!result.ok) return fail(result.error || 'FN → ALTIN dönüşümü tamamlanamadı.', result.status || 503, { code: result.code || 'bank_conversion_failed' });
        return json({
          ok: true,
          fn: Number(result.data.fn) || fn,
          gold: Number(result.data.gold) || 0,
          ref: result.data.txRef || ref,
          fnBalance: Number(result.data.fnBalance) || 0,
          replayed: !!result.data.replayed
        });
      }
      return fail('Asfalt Rüzgârı oyun bağlantı yolu bulunamadı.', 404, { code: 'not_found' });
    }

    if (path.startsWith('/api/mikro-klima/id/')) {
      const a = await c.appAuth(env, req, 'mikro-klima');
      if (!a) return fail('FOREVYE ID oturumu geçersiz veya süresi dolmuş.', 401, { code: 'id_session_required' });
      if (path === '/api/mikro-klima/id/sync') return climateIdSync(env, a, b);
      if (path === '/api/mikro-klima/id/buy') return climateIdBuy(env, a, b);
      if (path === '/api/mikro-klima/id/redeem') return climateIdRedeem(env, a, b);
      if (path === '/api/mikro-klima/id/mail-done') return climateIdMailDone(env, a, b);
      if (path === '/api/mikro-klima/id/admin/gift') return climateIdAdmin(req, env, a, b, 'gift');
      if (path === '/api/mikro-klima/id/admin/add') return climateIdAdmin(req, env, a, b, 'add');
      if (path === '/api/mikro-klima/id/admin/verify') return climateIdAdmin(req, env, a, b, 'verify');
      if (path === '/api/mikro-klima/id/admin/done') return climateIdAdmin(req, env, a, b, 'done');
      return fail('Bulunamadı.', 404);
    }
    if (path.startsWith('/api/astcam/id/')) {
      const a = await c.appAuth(env, req, 'astcam');
      if (!a) return fail('FOREVYE ID AstCam uygulama oturumu geçersiz veya süresi dolmuş.', 401, { code: 'id_session_required' });
      if (path === '/api/astcam/id/entitlement') return astcamEntitlement(env, a, b);
      return fail('AstCam kimlik yolu bulunamadı.', 404, { code: 'not_found' });
    }
    // Her kayıtlı FOREVYE uygulaması kendi app-scoped ID jetonuyla yalnızca
    // kendi abonelik kataloğu/durumu/satın alma uçlarına erişebilir.
    if (path.startsWith('/api/app/id/subscriptions/')) {
      const parts = path.split('/').filter(Boolean);
      const appId = parts[4] || '';
      const action = parts[5] || '';
      if (!/^[a-z0-9-]{2,40}$/.test(appId) || !['catalog','state','purchase','auto-renew'].includes(action)) return fail('Abonelik yolu geçersiz.', 404);
      const appSession = await c.appAuth(env, req, appId);
      if (!appSession) return fail('FOREVYE ID uygulama oturumu geçersiz veya süresi dolmuş.', 401, { code: 'id_session_required' });
      return idSubscriptionApi(req, env, appSession, b, '/api/subscriptions/' + action, appId);
    }
    if (path.startsWith('/api/npass/id/')) {
      const a = await c.appAuth(env, req, 'nexus-pass');
      if (!a) return fail('FOREVYE ID oturumu geçersiz veya süresi dolmuş.', 401, { code: 'id_session_required' });
      if (path === '/api/npass/id/sync') return idSync(env, a, b);
      if (path === '/api/npass/id/crystal/state') return idCrystalState(env, a, b);
      if (path === '/api/npass/id/crystal/transfer') return fail('Kristaller artık doğrudan Nexus Bank bakiyesinden kullanılır; aktarım gerekmez.', 410, { code: 'bank_is_source' });
      if (path === '/api/npass/id/pack/purchase') return idPackPurchase(env, a, b);
      if (path === '/api/npass/id/subscriptions/catalog') return idSubscriptionApi(req, env, a, b, '/api/subscriptions/catalog');
      if (path === '/api/npass/id/subscriptions/state') return idSubscriptionApi(req, env, a, b, '/api/subscriptions/state');
      if (path === '/api/npass/id/subscriptions/purchase') return idSubscriptionApi(req, env, a, b, '/api/subscriptions/purchase');
      if (path === '/api/npass/id/subscriptions/auto-renew') return idSubscriptionApi(req, env, a, b, '/api/subscriptions/auto-renew');
      if (path === '/api/npass/id/subscriptions/share-code') return idShareCode(env, req, a, b);
      const passRoutes = {
        '/api/npass/id/pass/state': '/api/ext/pass/state',
        '/api/npass/id/pass/catalog': '/api/ext/pass/catalog',
        '/api/npass/id/pass/purchases': '/api/ext/pass/purchases',
        '/api/npass/id/pass/purchase': '/api/ext/pass/purchase',
        '/api/npass/id/pass/payment-sources': '/api/ext/pass/payment-sources',
        '/api/npass/id/pass/auto-renew': '/api/ext/pass/auto-renew',
        '/api/npass/id/pass/share/create': '/api/ext/pass/share/create',
        '/api/npass/id/pass/share/redeem': '/api/ext/pass/share/redeem',
        '/api/npass/id/pass/share/revoke': '/api/ext/pass/share/revoke'
      };
      if (passRoutes[path]) return idPass(env, a, b, passRoutes[path]);
      return fail('Bulunamadı.', 404);
    }
    let u = null;
    if (PAIR.test(req.headers.get('Authorization') || '')) u = await auth(req, env);
    else {
      const a = await c.appAuth(env, req, 'nexus-pass');
      if (!a) return fail('Oturum geçersiz.', 401);
      if (path === '/api/npass/link/status') { const l = await env.DB.prepare('SELECT site_id FROM np_links WHERE uid=?').bind(a.uid).first(); return json({ ok: 1, linked: !!l, siteId: l ? l.site_id : null }); }
      if (path === '/api/npass/link') return link(env, req, b, a);
      if (path === '/api/npass/unlink') { await env.DB.prepare('DELETE FROM np_links WHERE uid=?').bind(a.uid).run(); return json({ ok: 1, linked: false }); }
      const l = await env.DB.prepare('SELECT site_id FROM np_links WHERE uid=?').bind(a.uid).first();
      if (!l) return json({ ok: false, code: 'no_crystal_account' }, 409);
      u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(l.site_id).first();
    }
    if (!u) return fail('Oturum geçersiz.', 401);
    switch (path) {
      case '/api/npass/me': return me(env, u);
      case '/api/npass/purchases': return purchases(env, u, b);
      case '/api/npass/purchase': return purchase(env, u, b);
    }
    return fail('Bulunamadı.', 404);
  }

  /* ===== Nexus bankası: sunucudan sunucuya hediye kartı bozdurma =====
     POST /api/ext/giftcard/redeem  başlıklar: x-nx-timestamp (ms), x-nx-signature = HMAC-SHA256(NEXUS_SECRET, "<ts>.<gövde>") hex
     gövde: { user_id, code: "NNNNNNNN CVV AA/YY", idempotency_key }
     200 { ok:true, amount:<kristal>, unit:'kristal', reference } · 4xx { ok:false, error:'invalid'|'used'|'expired' }
     Aynı kullanıcı aynı kartı tekrar gönderirse (ağ tekrarı) aynı reference döner; Nexus defteri referansla tekrar-güvenlidir. */
  async function hmac(secret, msg) {
    const te = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await crypto.subtle.sign('HMAC', k, te.encode(msg)));
  }
  const xfail = (error, s) => json({ ok: false, error }, s);
  // Sunucudan sunucuya tüm uçlar aynı imzayı kullanır (hediye kartı, posta). Geçerliyse null, değilse hazır hata yanıtı döner.
  async function signedOnly(req, env, raw) {
    if (!env.NEXUS_SECRET || env.NEXUS_SECRET.length < 16) return json({ ok: false, error: 'unavailable' }, 503);
    const ts = req.headers.get('x-nx-timestamp') || '', sig = req.headers.get('x-nx-signature') || '';
    if (!/^\d{10,16}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > 5 * 60e3) return json({ ok: false, error: 'bad_signature' }, 401);
    if (!eq(await hmac(env.NEXUS_SECRET, ts + '.' + raw), sig)) return json({ ok: false, error: 'bad_signature' }, 401);
    return null;
  }
  async function extRedeem(req, env, raw) {
    const denied = await signedOnly(req, env, raw);
    if (denied) return denied;
    let b; try { b = JSON.parse(raw); } catch (e) { return xfail('invalid', 400); }
    const uid = String(b.user_id || '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(uid)) return xfail('invalid', 400);
    await rlBump(env, 'xuse', uid);
    if ((await rlCount(env, 'xuse', uid)) > CFG.redeemPer10m) return json({ ok: false, error: 'rate_limited' }, 429);
    const d = String(b.code || '').replace(/\D/g, '');
    if (d.length !== 15) return xfail('invalid', 400);
    const no = d.slice(0, 8), cvv = d.slice(8, 11), ex = d.slice(11, 13) + '/' + d.slice(13, 15);
    if (!c.cardOk(no) || +d.slice(11, 13) < 1 || +d.slice(11, 13) > 12) return xfail('invalid', 400);
    await c.ensureCards(env);
    const K = CFG.cards, now = nowSec(), who = 'nx:' + uid;
    const row = await env.DB.prepare('SELECT no,cvv,ex,exp,n,status,to_id,lock_until,bad FROM gcards WHERE no=?').bind(no).first();
    if (!row || row.lock_until > now) return xfail('invalid', 400);
    const good = eq(row.cvv, cvv) & eq(row.ex, ex);
    if (!good) {
      const bad = row.bad + 1, lock = bad >= K.failLock;
      await env.DB.prepare('UPDATE gcards SET bad=?, lock_until=? WHERE no=?').bind(lock ? 0 : bad, lock ? now + K.lockMin * 60 : 0, no).run();
      return xfail('invalid', 400);
    }
    if (row.status === 'used') return row.to_id === who ? json({ ok: true, amount: row.n, unit: 'kristal', reference: 'mkgc:' + no, repeat: true }) : xfail('used', 400);
    if (row.status !== 'active') return xfail('invalid', 400);
    if (row.exp <= now) return xfail('expired', 400);
    const up = await env.DB.prepare("UPDATE gcards SET status='used', to_id=?, used_at=?, bad=0 WHERE no=? AND status='active' AND exp>?").bind(who, now, no, now).run();
    if (!up.meta.changes) return xfail('used', 400);
    await addLog(env, 'nexus', 'card_use', 0, 'nx:' + no);
    return json({ ok: true, amount: row.n, unit: 'kristal', reference: 'mkgc:' + no });
  }

  /* ===== Ortak posta: Nexus (ve ileride diğer Forevye sunucuları) e-postayı kendi Brevo anahtarı olmadan buradan gönderir =====
     POST /api/ext/mail  imza: giftcard ile aynı (x-nx-timestamp + x-nx-signature)   gövde: { to, subject, text }
     200 { ok:true } · 4xx { ok:false, error:'invalid'|'rate_limited' } · 503 { ok:false, error:'unavailable' }
     Alıcı başına 10 dakikada 5, toplamda 10 dakikada 80 posta (Brevo ücretsiz günlük 300 sınırını korur). */
  async function extMail(req, env, raw) {
    const denied = await signedOnly(req, env, raw);
    if (denied) return denied;
    let b; try { b = JSON.parse(raw); } catch (e) { return xfail('invalid', 400); }
    const to = String(b.to || '').trim().toLowerCase(), subject = String(b.subject || '').trim(), text = String(b.text || '');
    if (to.length > 254 || !/^[^\s@<>",;]{1,64}@[^\s@<>",;]{1,190}\.[^\s@<>",;]{2,}$/.test(to)) return xfail('invalid', 400);
    if (!subject || subject.length > 150 || /[\r\n]/.test(subject) || !text || text.length > 2000) return xfail('invalid', 400);
    await rlBump(env, 'xmail', to); await rlBump(env, 'xmailall', 'all');
    if ((await rlCount(env, 'xmail', to)) > 5 || (await rlCount(env, 'xmailall', 'all')) > 80) return json({ ok: false, error: 'rate_limited' }, 429);
    return (await sendMail(env, to, subject, text)) ? json({ ok: true }) : json({ ok: false, error: 'unavailable' }, 503);
  }

  /* ===== Altın fiyatı aktarımı: Nexus kristal fiyatını buradan alır; dış kaynağa (gold-api/Yahoo) yalnızca Mikro-Klima gider ve 60 sn önbellekler.
     GET /api/ext/gold → { ok:true, price:<USD/ons>, source, at, stale? }. Herkese açık veridir, imza gerekmez. Kaynak çökerse 15 dk'ya kadar son fiyat 'stale' ile döner. */
  // Tablo ilk kullanımda kendiliğinden kurulur (schema.sql'e dokunmadan çalışır); her istekte ek sorgu yapılmaz.
  async function goldRow(env) {
    const q = () => env.DB.prepare("SELECT v,t FROM ext_cache WHERE k='gold'").first();
    try { return await q(); } catch (e) {
      if (!/no such table/i.test(String(e && e.message || e))) throw e;
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS ext_cache(k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
      return q();
    }
  }
  const pickPrice = j => { for (const x of [j && j.price, j && j.priceUsd, j && j.rate, j && j.ask, j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta && j.chart.result[0].meta.regularMarketPrice]) { const n = Number(x); if (Number.isFinite(n)) return n; } return NaN; };
  async function extGold(req, env) {
    const t = nowMs(), row = await goldRow(env);
    const fresh = row && t - row.t < 60e3;
    if (fresh) { const v = JSON.parse(row.v); return json({ ok: true, price: v.price, source: v.source, at: row.t }); }
    const urls = [env.GOLD_UPSTREAM_1 || 'https://api.gold-api.com/price/XAU', env.GOLD_UPSTREAM_2 || 'https://query1.finance.yahoo.com/v8/finance/chart/GC=F?range=1d&interval=5m'];
    for (const url of urls) {
      try {
        const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'forevye-mikro/1.0' }, signal: AbortSignal.timeout(4000) });
        if (!r.ok) continue;
        const price = pickPrice(await r.json());
        if (!Number.isFinite(price) || price < 100 || price > 100000) continue;
        const source = new URL(url).hostname;
        await env.DB.prepare("INSERT INTO ext_cache(k,v,t) VALUES('gold',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, t=excluded.t").bind(JSON.stringify({ price, source }), t).run();
        return json({ ok: true, price, source, at: t });
      } catch (e) { /* sıradaki kaynak */ }
    }
    if (row && t - row.t < 15 * 60e3) { const v = JSON.parse(row.v); return json({ ok: true, price: v.price, source: v.source, at: row.t, stale: true }); }
    return json({ ok: false, error: 'unavailable' }, 503);
  }

  return { handle, extRedeem, extMail, extGold };
}
