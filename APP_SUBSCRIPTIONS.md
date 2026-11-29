# FOREVYE uygulamaları — ID, Pass ve abonelik entegrasyonu

Bu belge, `forevye-id` ve `MikroKlimaKontrolMerkezi` Worker'ının uygulama bazlı entegrasyonunu açıklar.
Mevcut iki Cloudflare hesabı ve iki Worker adresi ayrıdır; birbirinin yerine kullanılmaz.

## Sunucu ayrımı (değiştirilmedi)

- **Mikro-Klima / FOREVYE ID / uygulama abonelik API'si:** `https://mikroklimakontrolmerkezi.forevye.workers.dev`
  - ID PKCE uçları: `/identity/*`
  - Uygulama abonelik uçları: `/api/app/id/subscriptions/{app}/{catalog|state|purchase|auto-renew}`
  - Mantar Pano kodu: `/api/mantarpano/*`
  - Zamanlayıcı kodu: `/api/zamanlayici/*`
  - Retro Camera kodu: `/api/retro/*`
- **FOREVYE NEXUS / Banka:** `https://forevye-nexus.forevyenexus.workers.dev`
  - Banka harcaması ve kristal bakiyesi yalnızca bu Worker'da tutulur.
  - Mikro-Klima Worker, `NEXUS_BANK_API_URL` ve ortak `NEXUS_SECRET` ile sunucudan sunucuya imzalı istek atar.

İki Worker farklı Cloudflare hesaplarında kalır. `wrangler.toml` içindeki `NEXUS_BANK_API_URL` ve Nexus Worker `GIFTCARD_API_URL` mevcut değerleri korunmuştur.

## Uygulama kimlikleri

| Uygulama | FOREVYE ID app kimliği | Abonelik ürün uygulaması |
|---|---|---|
| Mantar Pano | `mantar-pano` | `mantarpano` |
| Zamanlayıcı | `zamanlayici` | `zamanlayici` |
| Retro Camera | `retro-camera` | `retro` |
| Cevaplar Kitabı | `cevaplar-kitabi` | `cevaplar-kitabi` |
| Mikro Simülasyon | `mikro-simulasyon` | `mikro-simulasyon` |
| Mikro Forge | `mikro-forge` | `mikro-forge` |
| Mikro Fraktal | `mikro-fraktal` | `mikro-fraktal` |
| Mikro Test | `mikro-test` | `mikro-test` |
| Mikro Baskı | `print` | `print` |
| MikroQR | `mikro-qr` | `mikro-qr` |
| Mikro Dosya Merkezi | `mikro-dosya-merkezi` | `mikro-dosya-merkezi` |
| Mikro Fark | `mikro-fark` | `mikro-fark` |

ID app tokenları uygulama bazlıdır. Örneğin `mikro-simulasyon` tokenı `cevaplar-kitabi` abonelik yolunda kabul edilmez.
Girişte PKCE kullanılır; uygulama parolayı veya ana ID oturum jetonunu almaz.

## Abonelik satın alma

İstemci fiyat gönderse bile sunucu onu kullanmaz. Ürün, fiyat ve süre `worker/index.js → subscriptionCatalog()` içinde oluşturulur.
Satın alma `subscriptionApi()` üzerinden yürür; ID hesabı doğrulanır, kristal bakiyesi Nexus Bank'tan kontrol edilir ve
harcama sabit işlem referansıyla yapılır. Tekrar istekleri aynı `idem` değeriyle çift tahsilat oluşturmaz.

Yeni uygulama tarifesi:
- Cevaplar Kitabı Plus: 3 gün 100 kristal, 7 gün 200 kristal

Mevcut Mantar Pano (Pro/Sınırsız) ve Zamanlayıcı (Plus/Premium) fiyatları değiştirilmedi.
Retro Camera Premium için 3/7 günlük tarife 250/500 kristal olarak açıldı.
Cevaplar Kitabı Plus, mevcut beş ücretsiz günlük açılış sınırını kaldırır ve gizli Plus sayfasını açar.
Diğer uygulamalarda ID bağlantısı ve abonelik istemcisi hazırdır; gerçek Premium araçları/gating kodu bulunmayan uygulamalar için satış ürünü özellikle eklenmedi. Böylece karşılığı olmayan üyelik satılmaz.
Ücretsiz araçlar ve mevcut özellikler üyelik eklemek için kaldırılmaz.

## Retro Camera kodları

Retro Camera istemcisi daha önce `/api/retro/redeem` ve `/api/retro/verify` çağırıyordu; bu Worker sürümünde bu yolların
tablo ve yönlendirmesi eksikti. Artık `rpasses` tablosu ilk kullanımda otomatik kurulur. Yönetici kod uçları:
- `/api/admin/rpass`
- `/api/admin/rpasses`

Açık doğrulama uçları:
- `POST /api/retro/redeem`
- `POST /api/retro/verify`

`RETRO_ORIGIN` sadece `https://mhaforevye.github.io` için; Mantar Pano `MP_ORIGIN` sadece `https://frovyes.github.io` için tanımlıdır.
Zamanlayıcı'nın mevcut `ZP_ORIGIN` listesi iki GitHub hesabını da korur.

## Uygulama tarafı

Uygulamalara `forevye-id.js` ve `forevye-subscriptions.js` eklenir. İlk dosya app-scoped PKCE oturumunu yönetir;
ikincisi abonelik kataloğunu, mevcut erişimi ve kristalle satın alma penceresini gösterir.
Vite projelerinde aynı dosyalar `public/` içinde de bulunur; statik uygulamalarda depo kökündedir.
PWA servis çalışanlarının kabuk sürümleri artırılmıştır; yeni entegrasyon dosyaları çevrimdışı kabuğa eklenmiştir.

`FOREVYE_ID.has('plus')`, `FOREVYE_ID.has('premium')` ve `FOREVYE_ID.subscriptionState()` uygulama kodlarının kullanabileceği
yetki yardımcılarıdır. Bir uygulamanın mevcut ücretsiz işlevi bu yama nedeniyle kapatılmaz.
