# Mikro-Klima — AstCam Worker yaması

Bu ZIP, AstCam'in FOREVYE ID ve kristal abonelik akışı için Mikro-Klima Worker kaynaklarına uygulanacak değişen dosyaları içerir.

## Aynı yollarla değiştir / ekle

- `worker/index.js` — AstCam tarife ve ürün, app-scoped katalog/durum/satın alma filtreleri, route yönlendirmesi.
- `worker/identity.js` — AstCam ID uygulama kaydı ve iki Pages hesabı için `astcam-auth/` yönlendirme izni.
- `worker/nexus.js` — AstCam'e özel imzalı entitlement, ES256 ve uygulama kapsamlı abonelik köprüsü.
- `tests/astcam-id.test.mjs` — yeni AstCam testleri.
- `.assetsignore` — testlerin ve barındırma filtresinin beklediği gerçek gizli dosya adı.

## Bir küçük eski dosya temizliği

`js/seri.js` dosyası bu projede artık kullanılmıyor ve mevcut `tests/site.test.mjs` testi kaldırılmış olmasını bekliyor. ZIP'e otomatik silme komutu koymadım; GitHub arayüzünden `js/seri.js` dosyasını ayrıca sil.

## Secret ve yayın

- Özel imza anahtarını ayrı verilen `ASTCAM_SIGN_KEY_SECRET.txt` içinden Cloudflare Worker Secret `ASTCAM_SIGN_KEY` olarak tanımla. Bu JWK'yi GitHub'a yükleme.
- Dosyaları depoya yüklemek tek başına canlı Worker'ı güncellemez. Worker'ı mevcut Cloudflare yayın sürecinle dağıt.
- Bu paket canlı sunucuya deploy edilmedi.

## Test

Tam Mikro-Klima kaynak ağacında `npm test`: 160 testten 158 başarılı, 2 atlanan, 0 başarısız. Atlananlar Node SQLite desteği gerektiren koşullardır.
