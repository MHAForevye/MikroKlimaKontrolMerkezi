# Mikro-Klima CRS ortak bakiye düzeltmesi (terminalsiz)

Bu ZIP, Mikro-Klima deposunun köküne yüklenecek dosyaları içerir. ZIP'i GitHub'a ZIP olarak yüklemeyin; önce bilgisayarda ZIP'ten dosyaları çıkartın, ardından içindeki klasör/dosyaları GitHub'da `Add file -> Upload files` ekranına bırakın.

## Bu düzeltme ne yapıyor?
- Mağaza'daki `Kristal bakiyen` alanı doğrulanmış FOREVYE ID ile Nexus Bank'ın canlı CRS bakiyesini gösterir.
- Banka bakiyesi doğrulanamadığında eski tarayıcı önbelleği gerçek bakiye gibi gösterilmez; `—` ve hata/açıklama görünür.
- Paket satın alma düğmeleri ancak Banka bakiyesi başarıyla eşitlendiyse etkinleşir.
- `Hediye kristal toplamı` geçmişte hesaba yüklenen hediye miktarını gösterir; bu bir bakiye değildir ve tekrar Banka'ya eklenmez.
- `Klima Site ID` eski Klima kayıt numarası olarak korunur; oturum ve ortak bakiye kimliği FOREVYE ID'dir.
- `index.html` içindeki `js/kristal.js` sürüm anahtarı değiştirildi; önceki sabit URL önbelleği kullanılmaz.

## GitHub yüklemesi
1. ZIP'i açın.
2. Mikro-Klima GitHub deposunun ana sayfasında `Add file -> Upload files` seçin.
3. ZIP içindeki `index.html`, `assets`, `js`, `worker`, `tests` yollarını aynen koruyarak sürükleyin.
4. GitHub dosyaları mevcut dosyalarla değiştirmek isteyecek; yalnızca listelenen aynı dosyalar için değişikliği kontrol edin.
5. Commit changes.

Bu ZIP yalnızca Mikro-Klima deposuna aittir. Nexus Banka, FOREVYE ID veya Nexus Pass deposuna yüklemeyin.

Not: Bu dosyaları GitHub'a commit etmek tek başına Cloudflare Worker deploy etmez. Mikro-Klima Worker'ının GitHub/Cloudflare bağlantısı otomatik deploy yapıyorsa Actions/Deploy tamamlanmasını bekleyin; değilse mevcut deploy yöntemi ayrıca gerekir. Banka ile sunucudan sunucuya bağlantı için Mikro-Klima Worker ortamında `NEXUS_BANK_API_URL` ve `NEXUS_SECRET`, Banka Worker ortamında eşleşen `GIFTCARD_API_SECRET` bulunmalıdır. Değerleri koda yazmayın.
