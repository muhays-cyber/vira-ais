# ⛵ ViraAIS — Tekne Takip & Deniz Haritası (PWA)

Tekneniz için telefon/tablet GPS'inden canlı konum yayınlayan, OpenSeaMap deniz haritası, çapa alarmı, çevredeki gerçek AIS gemileri, seyir defteri (GPX) ve canlı paylaşım linki sunan mobil uyumlu web uygulaması (PWA).

## Özellikler
- **Canlı Deniz Haritası**: Koyu Deniz / Standart / Uydu altlıkları + **OpenSeaMap** deniz işaretleri (fenerler, şamandıralar, limanlar, demirleme alanları).
- **Telefon / Tablet GPS Yayını**: Teknedeki bir telefondan tek tıkla `GPS Yayınla` ile canlı konum, hız (SOG - knot) ve rota (COG) akışı + ekranın kapanmaması için Wake Lock desteği.
- **Çapa Alarmı (Geofence)**: Mevcut konuma çapa bırakma, 15m–250m güvenli yarıçap ayarı, canlı sapma mesafesi ve yarıçap dışına çıkınca görsel + sesli alarm.
- **Çevredeki AIS Gemileri**:
  - Varsayılan olarak test için **Demo AIS Trafiği** ile hemen çalışır (CPA/TCPA hesaplaması dahil).
  - Ücretsiz [aisstream.io](https://aisstream.io) API anahtarınızı `AIS` paneline yapıştırarak (veya `AISSTREAM_API_KEY` ortam değişkeni ile) **gerçek canlı AIS gemilerini** görebilirsiniz.
- **Seyir Defteri (Logbook) & GPX**: Seyir başlatma, anlık not ekleme, toplam mesafe (NM) / maksimum hız kaydı, geçmiş rotaları haritada açma ve `.gpx` indirme.
- **Canlı Konum Paylaşımı**: Aile ve arkadaşlar için salt-okunur canlı takip linki (`/?share=<token>`).
- **Gece Görüş Modu**: Gece vardiyası için kırmızı filtreli düşük parlaklık modu.

## Çalıştırma
```bash
npm install
npm start
```
Uygulama varsayılan olarak `http://localhost:3080` adresinde açılır.

> **Mobilde GPS Notu**: Tarayıcılar `localhost` dışında konum (`Geolocation API`) erişimi için **HTTPS** ister. Telefondan canlı GPS göndermek için uygulamayı HTTPS destekli bir sunucuya (Render, Railway, Fly.io vb.) deploy edebilir veya yerel ağda Cloudflare Tunnel / Tailscale Serve ile HTTPS üzerinden açabilirsiniz.
