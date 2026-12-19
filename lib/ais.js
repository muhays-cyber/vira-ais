const WebSocket = require('ws');
const { movePoint, haversineNM, bearingDegrees, computeCPA } = require('./geo');

const USER_AGENT = 'ViraAIS/1.0 (https://openwaters.io)';
const MAX_DISPLAY_VESSELS = 120;

const SHIP_TYPE_CATEGORIES = (code) => {
  const n = Number(code) || 0;
  if (n >= 80 && n <= 89) return { key: 'tanker', label: 'Tanker' };
  if (n >= 70 && n <= 79) return { key: 'cargo', label: 'Yük Gemisi' };
  if (n >= 60 && n <= 69) return { key: 'passenger', label: 'Yolcu / Feribot' };
  if (n === 36) return { key: 'sailing', label: 'Yelkenli' };
  if (n === 37) return { key: 'pleasure', label: 'Gezi Teknesi' };
  if (n === 30) return { key: 'fishing', label: 'Balıkçı' };
  if (n >= 50 && n <= 59) return { key: 'special', label: 'Kılavuz / Römorkör' };
  return { key: 'other', label: 'Gemi' };
};

class AisService {
  constructor(getOwnPosition, onUpdate) {
    this.getOwnPosition = getOwnPosition;
    this.onUpdate = onUpdate;
    this.vessels = new Map(); // mmsi -> vessel object
    this.mode = 'openwaters'; // 'openwaters' | 'demo'
    this.apiKey = '';
    this.radiusNM = 12;
    this.ws = null;
    this.status = 'connecting';
    this.lastError = null;
    this.demoTimer = null;
    this.reconnectTimer = null;
    this.snapshotTimer = null;
    this.demoCenter = null;
  }

  configure({ mode, apiKey, radiusNM }) {
    this.mode = mode === 'demo' ? 'demo' : 'openwaters';
    this.apiKey = (apiKey || '').trim();
    this.radiusNM = Math.max(2, Math.min(50, Number(radiusNM) || 12));
    this.stop();
    this.vessels.clear();
    this.lastError = null;

    if (this.mode === 'openwaters') {
      this.startOpenWaters();
    } else {
      this.startDemo();
    }
  }

  stop() {
    if (this.demoTimer) {
      clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch (_) {}
      this.ws = null;
    }
  }

  getBoundingBox() {
    const own = this.getOwnPosition();
    const degLat = this.radiusNM / 60;
    const degLon = degLat / Math.max(0.2, Math.cos((own.lat * Math.PI) / 180));
    return [
      Number((own.lat - degLat).toFixed(4)),
      Number((own.lon - degLon).toFixed(4)),
      Number((own.lat + degLat).toFixed(4)),
      Number((own.lon + degLon).toFixed(4)),
    ];
  }

  async fetchAreaVessels(minLat, minLon, maxLat, maxLon) {
    // Clamp bbox size to reasonable max (~3 degrees) to stay fast
    const cMinLat = Math.max(-85, Math.min(85, Number(minLat)));
    const cMaxLat = Math.max(-85, Math.min(85, Number(maxLat)));
    const cMinLon = Math.max(-180, Math.min(180, Number(minLon)));
    const cMaxLon = Math.max(-180, Math.min(180, Number(maxLon)));
    if (
      Number.isNaN(cMinLat) ||
      Number.isNaN(cMaxLat) ||
      Number.isNaN(cMinLon) ||
      Number.isNaN(cMaxLon)
    ) {
      return [];
    }

    const url = `https://ais.openwaters.io/v1/vessels?bbox=${cMinLat.toFixed(4)},${cMinLon.toFixed(4)},${cMaxLat.toFixed(4)},${cMaxLon.toFixed(4)}&max_age=60m`;
    const headers = { 'User-Agent': USER_AGENT };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const geo = await res.json();
    const features = Array.isArray(geo.features) ? geo.features : [];
    const own = this.getOwnPosition();
    const now = Date.now();

    const result = [];
    for (const f of features) {
      const coords = f.geometry && f.geometry.coordinates;
      const p = f.properties || {};
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const mmsi = String(p.mmsi || f.id || '');
      if (!mmsi) continue;
      const lat = Number(coords[1]);
      const lon = Number(coords[0]);
      const cat = SHIP_TYPE_CATEGORIES(p.type);
      const v = {
        mmsi,
        name: (p.name || '').trim() || `MMSI ${mmsi}`,
        callsign: (p.callsign || '').trim(),
        shipType: p.type || 0,
        category: cat.key,
        categoryLabel: cat.label,
        lat,
        lon,
        sog: typeof p.sog === 'number' ? Number(p.sog.toFixed(1)) : 0,
        cog: typeof p.cog === 'number' ? Math.round(p.cog) : 0,
        heading:
          typeof p.heading === 'number' && p.heading >= 0 && p.heading <= 360
            ? p.heading
            : typeof p.cog === 'number'
            ? Math.round(p.cog)
            : 0,
        destination: (p.destination || '').trim(),
        length: p.length || null,
        demo: false,
        updatedAt: p.seen ? Date.parse(p.seen) || now : now,
      };
      const distNM = haversineNM(own.lat, own.lon, lat, lon);
      const bearing = Math.round(bearingDegrees(own.lat, own.lon, lat, lon));
      const { cpaNM, tcpaMin } = computeCPA(own, v);
      result.push({
        ...v,
        distanceNM: Number(distNM.toFixed(2)),
        bearing,
        cpaNM: cpaNM !== null ? Number(cpaNM.toFixed(2)) : null,
        tcpaMin: tcpaMin !== null ? Math.round(tcpaMin) : null,
      });
    }
    result.sort((a, b) => a.distanceNM - b.distanceNM);
    return result.slice(0, MAX_DISPLAY_VESSELS);
  }

  async fetchOpenWatersSnapshot() {
    const [minLat, minLon, maxLat, maxLon] = this.getBoundingBox();
    const url = `https://ais.openwaters.io/v1/vessels?bbox=${minLat},${minLon},${maxLat},${maxLon}&max_age=30m`;
    const headers = { 'User-Agent': USER_AGENT };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    try {
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const geo = await res.json();
      const features = Array.isArray(geo.features) ? geo.features : [];
      const now = Date.now();
      for (const f of features) {
        const coords = f.geometry && f.geometry.coordinates;
        const p = f.properties || {};
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const mmsi = String(p.mmsi || f.id || '');
        if (!mmsi) continue;
        const cat = SHIP_TYPE_CATEGORIES(p.type);
        this.vessels.set(mmsi, {
          mmsi,
          name: (p.name || '').trim() || `MMSI ${mmsi}`,
          callsign: (p.callsign || '').trim(),
          shipType: p.type || 0,
          category: cat.key,
          categoryLabel: cat.label,
          lat: Number(coords[1]),
          lon: Number(coords[0]),
          sog: typeof p.sog === 'number' ? Number(p.sog.toFixed(1)) : 0,
          cog: typeof p.cog === 'number' ? Math.round(p.cog) : 0,
          heading:
            typeof p.heading === 'number' && p.heading >= 0 && p.heading <= 360
              ? p.heading
              : typeof p.cog === 'number'
              ? Math.round(p.cog)
              : 0,
          destination: (p.destination || '').trim(),
          length: p.length || null,
          imo: p.imo || null,
          demo: false,
          updatedAt: p.seen ? Date.parse(p.seen) || now : now,
        });
      }
      this.pruneStale();
      if (this.status === 'connecting') this.status = 'connected';
      this.lastError = null;
      this.onUpdate();
    } catch (err) {
      this.lastError = err.message;
      this.onUpdate();
    }
  }

  startOpenWaters() {
    this.status = 'connecting';
    this.onUpdate();

    // Immediate snapshot so ships appear instantly
    this.fetchOpenWatersSnapshot();

    // Refresh snapshot every 2 minutes as safety net
    this.snapshotTimer = setInterval(() => {
      if (this.mode === 'openwaters') this.fetchOpenWatersSnapshot();
    }, 120000);

    try {
      const headers = { 'User-Agent': USER_AGENT };
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

      const ws = new WebSocket('wss://ais.openwaters.io/v1/stream', {
        headers,
        perMessageDeflate: true,
      });
      this.ws = ws;

      ws.on('open', () => {
        this.status = 'connected';
        this.lastError = null;
        const bbox = this.getBoundingBox();
        ws.send(JSON.stringify({ type: 'subscribe', bbox: [bbox] }));
        this.onUpdate();
      });

      ws.on('message', (data) => {
        try {
          const ev = JSON.parse(data.toString());
          if (ev.type === 'error') {
            this.lastError = ev.message || ev.error || 'AIS akış hatası';
            this.onUpdate();
            return;
          }
          if (ev.type === 'event') {
            this.handleOpenWatersEvent(ev);
          }
        } catch (_) {}
      });

      ws.on('error', (err) => {
        this.lastError = err.message;
        this.onUpdate();
      });

      ws.on('close', () => {
        if (this.mode === 'openwaters') {
          this.status = 'reconnecting';
          this.onUpdate();
          this.reconnectTimer = setTimeout(() => {
            if (this.mode === 'openwaters') this.startOpenWaters();
          }, 8000);
        }
      });
    } catch (err) {
      this.lastError = err.message;
      this.status = 'error';
      this.onUpdate();
    }
  }

  handleOpenWatersEvent(ev) {
    const mmsi = String(ev.mmsi || '');
    if (!mmsi) return;

    const existing = this.vessels.get(mmsi) || {
      mmsi,
      name: (ev.name || '').trim() || `MMSI ${mmsi}`,
      callsign: '',
      shipType: 0,
      category: 'other',
      categoryLabel: 'Gemi',
      lat: null,
      lon: null,
      sog: 0,
      cog: 0,
      heading: 0,
      destination: '',
      length: null,
      demo: false,
      updatedAt: Date.now(),
    };

    if (typeof ev.lat === 'number' && typeof ev.lon === 'number') {
      existing.lat = ev.lat;
      existing.lon = ev.lon;
    }
    if (typeof ev.sog === 'number') existing.sog = Number(ev.sog.toFixed(1));
    if (typeof ev.cog === 'number') existing.cog = Math.round(ev.cog);
    if (typeof ev.heading === 'number' && ev.heading >= 0 && ev.heading <= 360) {
      existing.heading = ev.heading;
    } else if (typeof ev.cog === 'number') {
      existing.heading = Math.round(ev.cog);
    }
    if (ev.name && ev.name.trim()) existing.name = ev.name.trim();
    if (ev.callsign && ev.callsign.trim()) existing.callsign = ev.callsign.trim();
    if (ev.destination && ev.destination.trim()) existing.destination = ev.destination.trim();
    if (ev.ship_type || ev.type_code) {
      const code = ev.ship_type || ev.type_code;
      existing.shipType = code;
      const cat = SHIP_TYPE_CATEGORIES(code);
      existing.category = cat.key;
      existing.categoryLabel = cat.label;
    }
    if (ev.length) existing.length = ev.length;
    existing.updatedAt = Date.now();

    if (typeof existing.lat === 'number' && typeof existing.lon === 'number') {
      this.vessels.set(mmsi, existing);
      this.pruneStale();
      this.onUpdate();
    }
  }

  seedDemoVessels() {
    const own = this.getOwnPosition();
    this.demoCenter = { lat: own.lat, lon: own.lon };
    const templates = [
      { mmsi: '271042810', name: 'MODA EXPRESS', callsign: 'TCMA2', shipType: 60, sog: 14.2, cog: 310, destination: 'KADIKOY - ADALAR', length: 42, offsetBearing: 235, offsetDistM: 2100 },
      { mmsi: '271001944', name: 'S/Y RÜZGAR', callsign: 'TC9RZ', shipType: 36, sog: 5.8, cog: 145, destination: 'BURGAZADA', length: 13, offsetBearing: 185, offsetDistM: 1450 },
      { mmsi: '249512000', name: 'M/V AEGEAN STAR', callsign: '9HA412', shipType: 70, sog: 11.6, cog: 42, destination: 'AMBARLI', length: 138, offsetBearing: 255, offsetDistM: 5200 },
      { mmsi: '271073511', name: 'M/T MARMARA ONE', callsign: 'TC7MO', shipType: 80, sog: 9.4, cog: 222, destination: 'IZMIT', length: 162, offsetBearing: 295, offsetDistM: 6400 },
      { mmsi: '271055109', name: 'BÜYÜKADA BALIKÇI', callsign: 'TC3BB', shipType: 30, sog: 3.1, cog: 95, destination: 'MARMARA', length: 18, offsetBearing: 155, offsetDistM: 3200 },
      { mmsi: '271088320', name: 'M/Y MELTEM', callsign: 'TC8ML', shipType: 37, sog: 8.7, cog: 268, destination: 'KALAMIS MARINA', length: 19, offsetBearing: 120, offsetDistM: 2700 },
    ];

    this.vessels.clear();
    const now = Date.now();
    for (const t of templates) {
      const pt = movePoint(own.lat, own.lon, t.offsetBearing, t.offsetDistM);
      const cat = SHIP_TYPE_CATEGORIES(t.shipType);
      this.vessels.set(t.mmsi, {
        mmsi: t.mmsi,
        name: t.name,
        callsign: t.callsign,
        shipType: t.shipType,
        category: cat.key,
        categoryLabel: cat.label,
        lat: pt.lat,
        lon: pt.lon,
        sog: t.sog,
        cog: t.cog,
        heading: t.cog,
        destination: t.destination,
        length: t.length,
        demo: true,
        updatedAt: now,
      });
    }
  }

  startDemo() {
    this.status = 'demo';
    this.seedDemoVessels();
    this.onUpdate();

    this.demoTimer = setInterval(() => {
      const own = this.getOwnPosition();
      if (this.demoCenter && haversineNM(own.lat, own.lon, this.demoCenter.lat, this.demoCenter.lon) > 25) {
        this.seedDemoVessels();
      }
      const now = Date.now();
      for (const v of this.vessels.values()) {
        const distM = v.sog * 0.514444 * 2;
        v.cog = (v.cog + (Math.random() - 0.5) * 1.6 + 360) % 360;
        v.heading = Math.round(v.cog);
        const next = movePoint(v.lat, v.lon, v.cog, distM);
        v.lat = next.lat;
        v.lon = next.lon;
        if (haversineNM(own.lat, own.lon, v.lat, v.lon) > 9) {
          v.cog = (bearingDegrees(v.lat, v.lon, own.lat, own.lon) + (Math.random() * 40 - 20) + 360) % 360;
        }
        v.updatedAt = now;
      }
      this.onUpdate();
    }, 2000);
  }

  pruneStale() {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [mmsi, v] of this.vessels.entries()) {
      if (v.updatedAt < cutoff) {
        this.vessels.delete(mmsi);
      }
    }
  }

  getSnapshot() {
    const own = this.getOwnPosition();
    const list = [];
    for (const v of this.vessels.values()) {
      const distNM = haversineNM(own.lat, own.lon, v.lat, v.lon);
      if (distNM > this.radiusNM * 1.4) continue;
      const bearing = Math.round(bearingDegrees(own.lat, own.lon, v.lat, v.lon));
      const { cpaNM, tcpaMin } = computeCPA(own, v);
      list.push({
        ...v,
        distanceNM: Number(distNM.toFixed(2)),
        bearing,
        cpaNM: cpaNM !== null ? Number(cpaNM.toFixed(2)) : null,
        tcpaMin: tcpaMin !== null ? Math.round(tcpaMin) : null,
      });
    }
    list.sort((a, b) => a.distanceNM - b.distanceNM);
    const trimmed = list.slice(0, MAX_DISPLAY_VESSELS);
    return {
      mode: this.mode,
      status: this.status,
      lastError: this.lastError,
      count: trimmed.length,
      totalInArea: list.length,
      vessels: trimmed,
    };
  }
}

module.exports = { AisService };
