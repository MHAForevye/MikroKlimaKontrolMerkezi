/* Mikro-Klima CRS cüzdanı: FOREVYE ID kimliği + Nexus Bank ortak kristal defteri.
   Eski Klima bakiyesi ilk ID eşleşmesinde sunucudan Banka'ya taşınır; günlük ödül, hediye ve satın alma
   işlemleri bundan sonra Banka'da işlenir. Tarayıcıdaki bakiye yalnızca önbellektir. */
(function () {
  'use strict';

  var CFG = {
    mail: ['mustafahakansunum', 'gmail.com'],    // app.js'teki gibi parçalı yazılır (botlar toplamasın)
    app: 'Astrophoto Cam',
    key: 'mk_kristal2',                           // yalnızca ilk bağlantıda eski hesabı Banka'ya taşımak için okunur
    oldKey: 'mk_kristal',
    owner: 'llbha0uxr6'                           // gizli kelimenin özeti: sadece yönetici bölümünü AÇAR, yetki vermez (yetki sunucuda ADMIN_TOKEN)
  };
  var SCFG = { daily: 30, packs: [{ name: '3 Günlük Paket', short: '3 günlük', cost: 500 }, { name: '7 Günlük Paket (Haftalık)', short: '7 günlük', cost: 1000 }] };

  var $ = function (id) { return document.getElementById(id); };
  var S = blank(), creds = null, todayS = '', offline = false, busy = false, lastSync = 0, madeList = [], lastNo = '';
  // Banka bakiyesi doğrulanmadan yerel önbellek hiçbir zaman canlı bakiye gibi gösterilmez.
  var bankSynced = false, bankMessage = 'FOREVYE ID oturumu bekleniyor; ortak Banka bakiyesi henüz okunmadı.';
  var CACHE_KEY = 'mk_crs_bank_cache_v1';

  function blank() { return { id: '--------', bal: 0, earned: 0, gift: 0, spent: 0, days: 0, first: '', last: '', cam: '', pending: '', reqs: [], codes: [] }; }
  function norm(s) {
    var b = blank(); for (var k in b) if (s && s[k] !== undefined && s[k] !== null) b[k] = s[k];
    if (!Array.isArray(b.reqs)) b.reqs = []; if (!Array.isArray(b.codes)) b.codes = [];
    return b;
  }

  /* ===== Yerel kayıt: bakiye sadece önbellek; eski Site ID anahtarı ilk ID bağlantısında taşınır ===== */
  function loadLocal() {
    try {
      var cache = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (cache && cache.s) { S = norm(cache.s); if (cache.cfg) SCFG = cache.cfg; }
    } catch (e) {}
    try {
      var o = JSON.parse(localStorage.getItem(CFG.key) || 'null');
      if (o && /^\d{8}$/.test(String(o.id)) && /^[A-Za-z0-9_-]{20,64}$/.test(String(o.token))) {
        creds = { id: String(o.id), token: String(o.token) };
        if (!S || S.id === '--------') { if (o.cache && o.cache.s) S = norm(o.cache.s); if (o.cache && o.cache.cfg) SCFG = o.cache.cfg; }
      }
    } catch (e) {}
  }
  function saveLocal(cfg) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ s: S, cfg: cfg || SCFG, savedAt: Date.now() })); } catch (e) {}
  }

  /* ===== Sunucu: bütün Klima para işlemleri ID jetonuyla Banka köprüsüne gider ===== */
  function api(path, body, admin) {
    var token = window.MKID && window.MKID.accessToken ? window.MKID.accessToken() : '';
    if (!token) { var noId = new Error('Önce Ayarlar bölümünden FOREVYE ID ile giriş yap.'); noId.status = 401; return Promise.reject(noId); }
    var payload = Object.assign({}, body || {});
    if (creds && path === '/sync') payload.hesap = creds.id + '.' + creds.token;
    if (path === '/sync' && S.streak) payload.hint = S.streak;

    function send(access, retried) {
      var h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access };
      if (admin) h['X-MK-Admin'] = admin;
      return fetch('/api/mikro-klima/id' + path, { method: 'POST', headers: h, body: JSON.stringify(payload), cache: 'no-store' }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          if (r.status === 401 && !retried && window.MKID && typeof window.MKID.refresh === 'function') {
            return window.MKID.refresh().then(function () {
              var fresh = window.MKID.accessToken();
              if (!fresh) throw new Error('FOREVYE ID oturumu yenilenemedi. Yeniden giriş yap.');
              return send(fresh, true);
            });
          }
          if (!r.ok) { var e = new Error(d.err || d.message || (d.error && d.error.message) || 'Sunucu hatası'); e.status = r.status; e.data = d; throw e; }
          return d;
        });
      }, function () { var e = new Error('Sunucuya ulaşılamadı. İnterneti kontrol et.'); e.net = true; throw e; });
    }
    return send(token, false);
  }

  function apply(d) {
    if (d.s) S = norm(d.s);
    if (d.bank && d.bank.linked === true) {
      S.bal = Math.max(0, Number(d.bank.crystals || 0));
      bankSynced = true;
      bankMessage = 'FOREVYE ID hesabındaki Nexus Bank ortak CRS bakiyesi canlı eşitlendi.';
    } else if (d.paymentSource === 'nexus_bank') {
      bankSynced = true;
      bankMessage = 'FOREVYE ID hesabındaki Nexus Bank ortak CRS bakiyesi güncellendi.';
    }
    if (d.cfg) SCFG = d.cfg;
    if (d.today) todayS = d.today;
    offline = false;
    if (creds) {
      // Eski sır yerel depodan kaldırılır. Sunucuda ID ↔ eski Klima hesabı bağı kalıcıdır.
      creds = null;
      try { localStorage.removeItem(CFG.key); localStorage.removeItem(CFG.key + '_old'); } catch (e) {}
    }
    saveLocal(d.cfg);
  }
  function sync() {
    if (busy) return Promise.resolve();
    busy = true; lastSync = Date.now();
    var ready = window.MKID && window.MKID.ready ? window.MKID.ready : Promise.resolve(false);
    return Promise.resolve(ready).then(function () {
      if (!window.MKID || !window.MKID.isAuthenticated()) {
        offline = false; bankSynced = false;
        bankMessage = 'Banka bakiyesini görmek ve kullanmak için FOREVYE ID ile giriş yap.';
        render();
        if ($('idAccountStatus')) $('idAccountStatus').textContent = 'CRS ortak cüzdanı için FOREVYE ID ile giriş yapmalısın.';
        return null;
      }
      bankSynced = false; bankMessage = 'Nexus Bank ortak CRS bakiyesi okunuyor…'; render();
      return api('/sync', {}).then(function (d) {
        if (!d.bank || d.bank.linked !== true) {
          bankSynced = false; bankMessage = 'Banka sunucusu canlı CRS bakiyesini doğrulamadı. Satın alma kapalı.';
          render(); return;
        }
        apply(d); render();
      }, function (e) {
        bankSynced = false;
        bankMessage = e.message || 'Banka ortak cüzdanına bağlanılamadı.';
        if (e.net || !e.status) offline = true;
        if (e.status === 429) toast(e.message);
        if (e.status === 409 && e.data && e.data.code === 'bank_account_not_found') toast('Bu FOREVYE ID için Banka hesabı bulunamadı. Aynı FOREVYE ID ile Nexus Banka’ya giriş yapıp hesabını oluştur; sonra Klima’ya dön.');
        else if (e.status && e.status !== 401) toast(e.message);
        render();
      });
    }).then(function () { busy = false; }, function () { busy = false; });
  }

  /* ===== Eski hesabı geri yükleme: sunucu 401 verince eski kimlik '_old' anahtarına yedeklenir ===== */
  function oldCreds() {
    try {
      var o = JSON.parse(localStorage.getItem(CFG.key + '_old'));
      if (o && /^\d{8}$/.test(String(o.id)) && /^[A-Za-z0-9_-]{20,64}$/.test(String(o.token)) && (!creds || creds.id !== String(o.id))) return { id: String(o.id), token: String(o.token) };
    } catch (e) {}
    return null;
  }
  function restoreOld() {
    var o = oldCreds(); if (!o) return;
    if (!confirm('Eski Klima cüzdanı FOREVYE ID hesabına bağlanıp Banka bakiyesine taşınacak. Devam edilsin mi?')) return;
    var cur = creds; creds = o;
    api('/sync', {}).then(function (d) {
      try { localStorage.removeItem(CFG.key + '_old'); } catch (x) {}
      apply(d); render(); toast('Eski Klima bakiyesi Nexus Banka ortak cüzdanına bağlandı. Bakiye: ' + S.bal);
    }, function (e) { creds = cur; toast(e.message); });
  }


  /* ===== Gizli kelime (sadece yönetici bölümünü açar) ===== */
  function h53n(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0, ch; i < str.length; i++) { ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  }
  function h53(str) { return h53n(str).toString(36); }
  function isOwnerWord(v) { return h53('mk|' + String(v).trim().toLocaleLowerCase('tr').replace(/\u0131/g, 'i')) === CFG.owner; }

  /* ===== Hediye kodu ===== */
  function normCode(v) { return String(v).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function fmtCode(c) { return c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8); }
  function adminKey() { var k = $('kAdm') ? $('kAdm').value.trim() : ''; if (!k) toast('Önce yönetici anahtarını yaz.'); return k; }
  function newIdem() { var a = new Uint32Array(4); crypto.getRandomValues(a); return 'mk' + Array.prototype.map.call(a, function (x) { return x.toString(16).padStart(8, '0'); }).join(''); }
  function amount() { var n = Math.floor(Number(String($('kGiftAmt').value).replace(/\s/g, '').replace(',', '.'))); return isFinite(n) && n >= 1 && n <= 100000 ? n : 0; }
  function giftMake() {
    var k = adminKey(); if (!k) return;
    var to = String($('kGiftTo').value).replace(/\D/g, '');
    if (!/^\d{8}$/.test(to)) return toast("Arkadaşının Site ID'si 8 haneli bir sayı olmalı.");
    var n = amount(); if (!n) return toast('1 ile 100000 arasında bir sayı yaz.');
    api('/admin/gift', { to: to, n: n }, k).then(function (d) {
      madeList = d.recent || []; render();
      $('kGiftOut').textContent = fmtCode(d.code);
      copy(fmtCode(d.code), 'Kod üretildi ve kopyalandı: ' + fmtCode(d.code) + ' (' + d.n + ' kristal, ID ' + d.to + ')');
    }, function (e) { toast(e.message); });
  }
  function giftAdd() {
    var k = adminKey(); if (!k) return;
    var to = String($('kGiftTo').value).replace(/\D/g, '') || S.id;
    var n = amount(); if (!n) return toast('1 ile 100000 arasında bir sayı yaz.');
    api('/admin/add', { to: to, n: n, idem: newIdem() }, k).then(function (d) {
      toast('+' + d.n + ' kristal eklendi (ID ' + d.to + '). Bakiye: ' + d.bal);
      if (d.to === S.id) sync();
    }, function (e) { toast(e.message); });
  }
  function giftRedeem() {
    var c = normCode($('kCode').value);
    if (c.length !== 13) return toast('Kod XXXX-XXXX-XXXXX biçiminde (13 harf/rakam).');
    api('/redeem', { code: c }).then(function (d) {
      apply(d); render(); $('kCode').value = '';
      toast('+' + d.added + ' kristal hediye edildi! Bakiye: ' + S.bal);
    }, function (e) { toast(e.message); });
  }
  function verify() {
    var k = adminKey(); if (!k) return;
    api('/admin/verify', { text: $('kVerIn').value }, k).then(function (d) {
      lastNo = d.no || ''; $('kVerOut').textContent = d.out;
    }, function (e) { $('kVerOut').textContent = e.message; });
  }
  function reqDone() {
    var k = adminKey(); if (!k) return;
    if (!lastNo) return toast('Önce maili doğrula.');
    api('/admin/done', { no: lastNo }, k).then(function () { toast('#' + lastNo + ' tamamlandı olarak işaretlendi.'); }, function (e) { toast(e.message); });
  }

  /* ===== Küçük bildirim ===== */
  var toastEl, toastT;
  function toast(msg) {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'k-toast'; toastEl.setAttribute('role', 'status'); document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(function () { toastEl.classList.remove('show'); }, 3800);
  }
  function copy(txt, okMsg) {
    var done = function () { toast(okMsg); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, function () { prompt('Elle kopyala:', txt); });
    else prompt('Elle kopyala:', txt);
  }

  /* ===== Mail ===== */
  function mailAddr() { return CFG.mail.join('@'); }
  function mailSubject(r) { return 'Aktivasyon Kodu Talebi - ' + CFG.app + ' (' + r.pack + ') #' + r.no; }
  function mailBody(r) {
    return [
      'Merhaba,', '',
      "Hava durumu sitemdeki ID'm: " + S.id,
      'Mağazadan ' + r.cost + ' kristal harcayarak ' + r.pack + ' ' + CFG.app + ' aktivasyon hakkı aldım.',
      CFG.app + " ID'm: " + r.cam, '',
      'Talep no: ' + r.no,
      'Talep zamanı: ' + r.t,
      'Giriş günü: ' + S.days + ' (giriş ödülü ' + S.earned + ', hediye ' + S.gift + ', harcanan ' + S.spent + ', kalan ' + S.bal + ')', '',
      'Talep sunucuda kayıtlıdır; numarayı kontrol edip aktivasyon kodumu gönderebilir misiniz? Gerekirse ekran görüntüsünü bu maile ekleyeceğim.'
    ].join('\r\n');
  }
  var isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  function openMail(r) {
    if (!isMobile) return openGmail(r);       // bilgisayarda mailto çoğu zaman sessizce hiçbir şey yapmaz
    location.href = 'mailto:' + mailAddr() + '?subject=' + encodeURIComponent(mailSubject(r)) + '&body=' + encodeURIComponent(mailBody(r));
  }
  function openGmail(r) {
    var u = 'https://mail.google.com/mail/?view=cm&fs=1&to=' + encodeURIComponent(mailAddr()) + '&su=' + encodeURIComponent(mailSubject(r)) + '&body=' + encodeURIComponent(mailBody(r).replace(/\r\n/g, '\n'));
    if (!window.open(u, '_blank', 'noopener')) location.href = u;
  }
  function pendingReq() { for (var i = 0; i < S.reqs.length; i++) if (S.reqs[i].no === S.pending) return S.reqs[i]; return null; }

  /* ===== Satın alma ===== */
  function buy(i) {
    var pk = SCFG.packs[i]; if (!pk) return;
    var cam = $('kCamId').value.trim();
    S.cam = cam.slice(0, 60);
    if (!bankSynced) return toast(bankMessage || 'Önce FOREVYE ID ile Banka bakiyeni eşitle.');
    if (S.bal < pk.cost) { render(); return toast('Nexus Bank ortak CRS bakiyen yetersiz.'); }
    if (cam.length < 3) { $('kCamId').focus(); return toast('Önce ' + CFG.app + " ID'ni yaz."); }
    if (!confirm(pk.name + ' için ' + pk.cost + ' kristal harcanacak ve mail taslağı açılacak. Devam edilsin mi?')) return;
    api('/buy', { pack: i, cam: S.cam, idem: newIdem() }).then(function (d) {
      apply(d); render(); openMail(d.req);
    }, function (e) {
      if (e.data && e.data.s) { apply(e.data); render(); }
      toast(e.message);
    });
  }

  /* ===== Ekran ===== */
  function render() {
    if (!$('storePage')) return;
    if ($('kVer')) $('kVer').textContent = 'CRS ortak cüzdan · Nexus Banka';
    if ($('kOldWrap')) $('kOldWrap').hidden = true;
    var idReady = !!(window.MKID && window.MKID.isAuthenticated && window.MKID.isAuthenticated());
    $('kBal').textContent = bankSynced ? Math.floor(S.bal).toLocaleString('tr-TR') : '—';
    if ($('kBankStatus')) {
      $('kBankStatus').textContent = bankSynced ? bankMessage : (bankMessage || 'Banka bakiyesi doğrulanmadı.');
      $('kBankStatus').setAttribute('data-synced', bankSynced ? 'true' : 'false');
    }
    if ($('kBankLogin')) $('kBankLogin').hidden = idReady;
    $('kId').textContent = S.id;
    if (document.activeElement !== $('kCamId')) $('kCamId').value = S.cam;
    $('kToday').textContent = (offline ? 'Sunucuya bağlanılamadı, son bilinen bakiye gösteriliyor. ' : '') +
      (S.last && S.last === todayS ? 'Bugünkü giriş ödülün alındı (+' + SCFG.daily + '). ' : '') + 'Toplam giriş günü: ' + S.days + '.' + (S.gift ? ' Hediye kristal toplamı: ' + S.gift + '.' : '');

    var box = $('kPacks'); box.textContent = '';
    SCFG.packs.forEach(function (pk, i) {
      var ok = bankSynced && S.bal >= pk.cost;
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'setting-btn k-pack' + (ok ? '' : ' k-off');
      b.setAttribute('aria-disabled', (ok && idReady && bankSynced) ? 'false' : 'true');
      b.disabled = !idReady || !bankSynced;
      var ic = document.createElement('span'); ic.className = 'ico'; ic.dataset.ico = 'gem'; ic.style.setProperty('--s', '22px');
      var tx = document.createElement('span'); tx.className = 'k-pack-tx';
      tx.appendChild(document.createTextNode(pk.name));
      var sm = document.createElement('small');
      sm.textContent = !idReady ? 'Önce FOREVYE ID ile giriş yap' : (!bankSynced ? 'Nexus Bank bakiyesi eşitleniyor / bağlantı gerekli' : (ok ? 'Ortak Banka bakiyesinden al' : 'Yetersiz kristal · yaklaşık ' + Math.ceil((pk.cost - S.bal) / SCFG.daily) + ' gün daha'));
      tx.appendChild(sm);
      var st = document.createElement('span'); st.className = 'state'; st.textContent = pk.cost + ' kristal';
      b.appendChild(ic); b.appendChild(tx); b.appendChild(st);
      b.addEventListener('click', function () { buy(i); });
      box.appendChild(b);
    });
    $('kLow').hidden = !bankSynced || S.bal >= Math.min.apply(null, SCFG.packs.map(function (p) { return p.cost; }));

    var pr = pendingReq(), pb = $('kPending');
    pb.hidden = !pr;
    if (pr) $('kPendingTx').textContent = 'Bekleyen talep: ' + pr.pack + ' · Talep no ' + pr.no + '. Alıcı: ' + mailAddr() + '. Mail açılmadıysa aşağıdaki düğmeleri kullan; kristalin zaten düşüldü.';

    var h = $('kHist'); h.textContent = '';
    $('kHistWrap').style.display = S.reqs.length ? '' : 'none';
    if (S.reqs.length) {
      S.reqs.slice(-5).reverse().forEach(function (r) {
        var d = document.createElement('div'); d.textContent = r.t + ' · ' + r.pack + ' · ' + r.cost + ' kristal · #' + r.no + (r.status === 'done' ? ' · tamamlandı' : ''); h.appendChild(d);
      });
    }
    var m = $('kMade'); m.textContent = '';
    madeList.forEach(function (r) {
      var d = document.createElement('div'); d.textContent = r.t + ' · ID ' + r.to + ' · ' + r.n + ' kristal · ' + fmtCode(r.c); m.appendChild(d);
    });
    if (typeof paintIcons === 'function') paintIcons();
  }

  /* ===== Mağaza sayfası ===== */
  function openStore() {
    var p = $('storePage'); render(); sync();
    p.classList.add('show'); p.scrollTop = 0; document.body.style.overflow = 'hidden'; $('storeBack').focus();
  }
  function closeStore() {
    $('storePage').classList.remove('show'); document.body.style.overflow = ''; $('kOwner').hidden = true;
    if ($('kAdm')) $('kAdm').value = '';
    var b = $('btnStore'); if (b) b.focus();
  }

  /* ===== Bağlantılar ===== */
  function init() {
    loadLocal();
    render();
    sync();                        // ödül sunucuda işlenir; sadece Mağaza sayfasında görünür

    if (!$('storePage')) return;
    $('btnStore').addEventListener('click', openStore);
    $('storeBack').addEventListener('click', closeStore);
    if ($('kBankLogin')) $('kBankLogin').addEventListener('click', function () {
      if (window.MKID && typeof window.MKID.login === 'function') window.MKID.login().catch(function (e) { toast(e.message); });
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && $('storePage').classList.contains('show')) closeStore(); });
    $('kCamId').addEventListener('input', function () {
      if (!isOwnerWord(this.value)) return;
      this.value = ''; S.cam = '';
      $('kOwner').hidden = false;
      $('kOwner').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    if ($('kRestoreOld')) $('kRestoreOld').addEventListener('click', restoreOld);
    $('kGiftAdd').addEventListener('click', giftAdd);
    $('kGiftMake').addEventListener('click', giftMake);
    $('kVerBtn').addEventListener('click', verify);
    $('kVerDone').addEventListener('click', reqDone);
    $('kCodeUse').addEventListener('click', giftRedeem);
    $('kCode').addEventListener('keydown', function (e) { if (e.key === 'Enter') giftRedeem(); });
    $('kGiftClose').addEventListener('click', function () { $('kOwner').hidden = true; if ($('kAdm')) $('kAdm').value = ''; });
    $('kCamId').addEventListener('change', function () { S.cam = this.value.trim().slice(0, 60); });
    $('kCopyId').addEventListener('click', function () { copy(S.id, 'ID kopyalandı: ' + S.id); });
    $('kMailAgain').addEventListener('click', function () { var r = pendingReq(); if (r) openMail(r); });
    $('kMailGmail').addEventListener('click', function () { var r = pendingReq(); if (r) openGmail(r); });
    $('kMailCopy').addEventListener('click', function () {
      var r = pendingReq(); if (!r) return;
      copy('Alıcı: ' + mailAddr() + '\nKonu: ' + mailSubject(r) + '\n\n' + mailBody(r).replace(/\r\n/g, '\n'), 'Mail metni kopyalandı.');
    });
    $('kMailDone').addEventListener('click', function () {
      api('/mail-done').then(function (d) { apply(d); render(); }, function (e) { toast(e.message); });
    });
    document.addEventListener('visibilitychange', function () {   // sekme gün değişiminden sonra açılırsa ödül ver
      if (document.visibilityState !== 'visible' || Date.now() - lastSync < 60000) return;
      sync();
    });
  }

  /* Yedeklerde artık cüzdan sırrı taşınmaz; FOREVYE ID hesabı tek kimliktir. Eski yedek yalnızca ilk bağlantıda aktarım anahtarı olabilir. */
  window.MKKristal = {
    exportData: function () { return undefined; },
    importData: function (o) {
      if (!o || !/^\d{8}$/.test(String(o.id)) || !/^[A-Za-z0-9_-]{20,64}$/.test(String(o.token))) {
        toast('Eski kristal yedeği geçersiz. Artık CRS bakiyesi FOREVYE ID ve Nexus Banka hesabındadır.'); return Promise.resolve(false);
      }
      if (!window.MKID || !window.MKID.isAuthenticated()) { toast('Önce FOREVYE ID ile giriş yap; eski Klima bakiyesi o hesaba taşınacak.'); return Promise.resolve(false); }
      var old = creds; creds = { id: String(o.id), token: String(o.token) };
      return api('/sync', {}).then(function (d) { apply(d); render(); toast('Eski Klima hesabı ortak CRS cüzdanına bağlandı. Bakiye: ' + S.bal); return true; }, function (e) {
        creds = old; toast(e.message); return false;
      });
    },
    cfg: function () { return SCFG; },
    streak: function () { return S.streak || null; }
  };


  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
