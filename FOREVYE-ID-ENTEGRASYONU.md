# Mikro-Klima – FOREVYE ID entegrasyonu

Bu yama Mikro-Klima ayarlarına FOREVYE ID giriş/çıkışını ekler. Akış OAuth yetkilendirme kodu + PKCE kullanır; tarayıcıda parola tutulmaz. Kalıcı olarak yalnızca döndürülen uygulama yenileme jetonu saklanır ve her yenilemede döndürülür.

- Uygulama kimliği: `mikro-klima`
- Geri dönüş adresi: `https://mikroklimakontrolmerkezi.forevye.workers.dev/`
- ID API: aynı Worker üzerindeki `/identity/*` yolları
- ID site adresi: Worker yapılandırmasından `/identity/client-config` ile alınır.

**Önemli:** Bu arayüz girişi mevcut Mikro-Klima kristal cüzdanını otomatik olarak birleştirmez veya eski yerel cüzdan anahtarını silmez. Banka hesabı ve Mikro-Klima bakiyesi arasında tam tek-defter (otomatik borç/alacak) için ayrı bakiye taşıma ve harcama migrasyonu gerekir. Bu yamada Pass satın alımları Nexus Bank'ın mevcut ortak bakiyesini kullanır.
