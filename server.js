const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const {
  loadStore,
  scheduleSave,
  generateShareToken,
} = require('./lib/store');
const { haversineMeters, haversineNM, movePoint } = require('./lib/geo');
const { AisService } = require('./lib/ais');
const { fetchWeatherAndMarine } = require('./lib/weather');

const PORT = Number(process.env.PORT) || 3080;
const ADMIN_PIN = (process.env.ADMIN_PIN || '').trim();
const TRACCAR_DEVICE_ID = (process.env.TRACCAR_DEVICE_ID || '').trim();

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));

const BOAT_PHOTO_PATH = path.join(__dirname, 'data', 'boat-photo.jpg');
const vesselPhotoCache = new Map();

function isAuthorized(req) {
  if (!ADMIN_PIN) return true;
  const pin = req.headers['x-admin-pin'] || req.query.pin || '';
  return String(pin) === ADMIN_PIN;
}

function requireAdmin(req, res, next) {
  if (isAuthorized(req)) return next();
  return res.status(401).json({ error: 'Yönetici PIN kodu gerekli.', authRequired: true });
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const state = loadStore();

// Simulation timer for easy desk testing
let simInterval = null;
let simActive = false;
let simHeading = state.position.cog || 215;

function getPublicState(readOnly = false) {
  return {
    readOnly,
    authEnabled: Boolean(ADMIN_PIN),
    traccarDeviceId: readOnly ? null : TRACCAR_DEVICE_ID || state.boat.mmsi || 'vira1',
    hasBoatPhoto: fs.existsSync(BOAT_PHOTO_PATH),
    boat: state.boat,
    position: state.position,
    track: state.track,
    anchor: state.anchor,
    activeVoyage: state.activeVoyage,
    voyages: readOnly ? [] : state.voyages,
    shareEnabled: state.shareEnabled,
    shareToken: readOnly ? null : state.shareToken,
    simActive,
    ais: aisService.getSnapshot(),
    aisConfig: readOnly
      ? { mode: state.aisConfig.mode, radiusNM: state.aisConfig.radiusNM }
      : {
          mode: state.aisConfig.mode,
          hasApiKey: Boolean(state.aisConfig.apiKey),
          radiusNM: state.aisConfig.radiusNM,
        },
  };
}

function broadcast(type, payload) {
  const fullMsg = JSON.stringify({ type, payload });
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (client.readOnly && type === 'state') {
      client.send(JSON.stringify({ type, payload: getPublicState(true) }));
    } else {
      client.send(fullMsg);
    }
  }
}

let aisBroadcastTimer = null;
function scheduleAisBroadcast() {
  if (aisBroadcastTimer) return;
  aisBroadcastTimer = setTimeout(() => {
    aisBroadcastTimer = null;
    broadcast('ais', aisService.getSnapshot());
  }, 400);
}

const aisService = new AisService(
  () => state.position,
  () => scheduleAisBroadcast()
);
aisService.configure(state.aisConfig);

function updatePosition({ lat, lon, sog, cog, heading, accuracy, battery, source }) {
  if (typeof lat !== 'number' || typeof lon !== 'number' || Number.isNaN(lat) || Number.isNaN(lon)) {
    return;
  }

  const prev = state.position;
  const now = Date.now();
  const movedMeters = prev ? haversineMeters(prev.lat, prev.lon, lat, lon) : 0;

  state.position = {
    lat: Number(lat.toFixed(6)),
    lon: Number(lon.toFixed(6)),
    sog: typeof sog === 'number' && !Number.isNaN(sog) ? Number(Math.max(0, sog).toFixed(1)) : 0,
    cog:
      typeof cog === 'number' && !Number.isNaN(cog)
        ? Math.round(((cog % 360) + 360) % 360)
        : prev.cog || 0,
    heading:
      typeof heading === 'number' && !Number.isNaN(heading)
        ? Math.round(((heading % 360) + 360) % 360)
        : typeof cog === 'number' && !Number.isNaN(cog)
        ? Math.round(((cog % 360) + 360) % 360)
        : prev.heading || 0,
    accuracy: typeof accuracy === 'number' ? Math.round(accuracy) : 5,
    battery: typeof battery === 'number' && !Number.isNaN(battery) ? Math.round(battery) : prev.battery ?? null,
    source: source || 'gps',
    timestamp: now,
  };

  // Append to live track if moved >= 5m or track is empty
  const lastTrack = state.track[state.track.length - 1];
  if (
    !lastTrack ||
    haversineMeters(lastTrack.lat, lastTrack.lon, lat, lon) >= 5
  ) {
    state.track.push({
      lat: state.position.lat,
      lon: state.position.lon,
      sog: state.position.sog,
      cog: state.position.cog,
      ts: now,
    });
    if (state.track.length > 1500) {
      state.track = state.track.slice(-1500);
    }
  }

  // Update active voyage stats
  if (state.activeVoyage) {
    const v = state.activeVoyage;
    const lastV = v.points[v.points.length - 1];
    if (!lastV || haversineMeters(lastV.lat, lastV.lon, lat, lon) >= 8) {
      if (lastV) {
        const segNM = haversineNM(lastV.lat, lastV.lon, lat, lon);
        if (segNM < 5) {
          v.distanceNM = Number((v.distanceNM + segNM).toFixed(3));
        }
      }
      v.points.push({
        lat: state.position.lat,
        lon: state.position.lon,
        sog: state.position.sog,
        ts: now,
      });
      if (v.points.length > 3000) {
        v.points = v.points.filter((_, i) => i % 2 === 0 || i === v.points.length - 1);
      }
    }
    if (state.position.sog > v.maxSog) {
      v.maxSog = state.position.sog;
    }
  }

  // Evaluate anchor alarm
  if (state.anchor.active && state.anchor.lat !== null && state.anchor.lon !== null) {
    const drift = Math.round(
      haversineMeters(state.anchor.lat, state.anchor.lon, lat, lon)
    );
    state.anchor.driftMeters = drift;
    const exceeded = drift > state.anchor.radiusMeters;
    if (exceeded && !state.anchor.alarm) {
      state.anchor.alarm = true;
      state.anchor.acknowledged = false;
    } else if (!exceeded) {
      state.anchor.alarm = false;
      state.anchor.acknowledged = false;
    }
  }

  scheduleSave(state);
  broadcast('telemetry', {
    position: state.position,
    anchor: state.anchor,
    activeVoyage: state.activeVoyage,
    movedMeters: Math.round(movedMeters),
  });
}

function startSimulation() {
  if (simInterval) return;
  simActive = true;
  simHeading = state.position.cog || 225;
  simInterval = setInterval(() => {
    const speedKnots = state.anchor.active ? 1.8 : 6.2 + (Math.random() - 0.5) * 0.8;
    // If anchor is active, simulate gentle drifting so user can test anchor alarm!
    if (state.anchor.active) {
      simHeading = (simHeading + (Math.random() - 0.35) * 14 + 360) % 360;
    } else {
      simHeading = (simHeading + (Math.random() - 0.5) * 6 + 360) % 360;
    }
    const distM = speedKnots * 0.514444 * 1.5;
    const next = movePoint(state.position.lat, state.position.lon, simHeading, distM);
    updatePosition({
      lat: next.lat,
      lon: next.lon,
      sog: speedKnots,
      cog: simHeading,
      heading: simHeading,
      accuracy: 4,
      source: 'sim',
    });
  }, 1500);
  broadcast('state', getPublicState(false));
}

function stopSimulation() {
  if (simInterval) {
    clearInterval(simInterval);
    simInterval = null;
  }
  simActive = false;
  broadcast('state', getPublicState(false));
}

// --- REST API ---

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), boat: state.boat.name });
});

app.post('/api/auth/verify', (req, res) => {
  if (!ADMIN_PIN) return res.json({ ok: true, authEnabled: false });
  const pin = String(req.body?.pin || '').trim();
  if (pin === ADMIN_PIN) return res.json({ ok: true, authEnabled: true });
  return res.status(401).json({ ok: false, error: 'PIN kodu hatalı.' });
});

// Traccar Client (OsmAnd protocol) 24/7 background GPS receiver (iOS & Android)
function handleTraccar(req, res) {
  const q = { ...(req.query || {}), ...(req.body || {}) };
  const expectedId = TRACCAR_DEVICE_ID || state.boat.mmsi || 'vira1';
  const incomingId = String(q.id || q.deviceid || '').trim();

  if (expectedId && incomingId && incomingId !== expectedId) {
    return res.status(403).send('Invalid device id');
  }

  const lat = Number(q.lat);
  const lon = Number(q.lon);
  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return res.status(400).send('Missing lat/lon');
  }

  // Traccar OsmAnd protocol sends speed in knots
  const sog = q.speed !== undefined ? Number(q.speed) : 0;
  const cog = q.bearing !== undefined ? Number(q.bearing) : undefined;
  const accuracy = q.accuracy !== undefined ? Number(q.accuracy) : 8;
  const battery = q.batt !== undefined ? Number(q.batt) : undefined;

  if (simActive) stopSimulation();
  updatePosition({ lat, lon, sog, cog, heading: cog, accuracy, battery, source: 'traccar' });
  return res.status(200).send('OK');
}

app.get('/api/traccar', handleTraccar);
app.post('/api/traccar', handleTraccar);

app.get('/api/state', (req, res) => {
  const token = req.query.share;
  if (token) {
    if (!state.shareEnabled || token !== state.shareToken) {
      return res.status(403).json({ error: 'Paylaşım bağlantısı geçersiz veya kapalı.' });
    }
    return res.json(getPublicState(true));
  }
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: 'Yönetici PIN kodu gerekli.', authRequired: true });
  }
  res.json(getPublicState(false));
});

app.post('/api/position', requireAdmin, (req, res) => {
  const { lat, lon, sog, cog, heading, accuracy, battery, source } = req.body || {};
  if (typeof lat !== 'number' || typeof lon !== 'number') {
    return res.status(400).json({ error: 'lat ve lon sayısal olmalıdır.' });
  }
  if (simActive && source === 'gps') {
    stopSimulation();
  }
  updatePosition({ lat, lon, sog, cog, heading, accuracy, battery, source: source || 'gps' });
  res.json({ ok: true, position: state.position, anchor: state.anchor });
});

app.post('/api/track/clear', requireAdmin, (_req, res) => {
  state.track = [
    {
      lat: state.position.lat,
      lon: state.position.lon,
      sog: state.position.sog,
      cog: state.position.cog,
      ts: Date.now(),
    },
  ];
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true });
});

app.post('/api/boat', requireAdmin, (req, res) => {
  const { name, mmsi, callsign, type, lengthM, beamM } = req.body || {};
  if (name) state.boat.name = String(name).slice(0, 60);
  if (mmsi) state.boat.mmsi = String(mmsi).replace(/\D/g, '').slice(0, 9);
  if (callsign !== undefined) state.boat.callsign = String(callsign).toUpperCase().slice(0, 12);
  if (type) state.boat.type = String(type).slice(0, 40);
  if (lengthM !== undefined) state.boat.lengthM = Number(lengthM) || state.boat.lengthM;
  if (beamM !== undefined) state.boat.beamM = Number(beamM) || state.boat.beamM;
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, boat: state.boat });
});

// Own boat photo upload / serve / delete
app.get('/api/boat/photo', (_req, res) => {
  if (!fs.existsSync(BOAT_PHOTO_PATH)) {
    return res.status(404).end();
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(BOAT_PHOTO_PATH).pipe(res);
});

app.post('/api/boat/photo', requireAdmin, (req, res) => {
  const dataUrl = String(req.body?.dataUrl || '');
  const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    return res.status(400).json({ error: 'Geçersiz fotoğraf formatı.' });
  }
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) {
    return res.status(400).json({ error: 'Fotoğraf 3 MB sınırını aşıyor.' });
  }
  fs.mkdirSync(path.dirname(BOAT_PHOTO_PATH), { recursive: true });
  fs.writeFileSync(BOAT_PHOTO_PATH, buf);
  state.boat.photoUpdatedAt = Date.now();
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, photoUpdatedAt: state.boat.photoUpdatedAt });
});

app.delete('/api/boat/photo', requireAdmin, (_req, res) => {
  try {
    if (fs.existsSync(BOAT_PHOTO_PATH)) fs.unlinkSync(BOAT_PHOTO_PATH);
  } catch (_) {}
  state.boat.photoUpdatedAt = null;
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true });
});

// Public AIS vessel photo lookup (Wikimedia Commons by IMO / name)
app.get('/api/vessel-photo', async (req, res) => {
  const mmsi = String(req.query.mmsi || '').replace(/\D/g, '');
  const imo = String(req.query.imo || '').replace(/\D/g, '');
  const name = String(req.query.name || '').trim();
  const cacheKey = imo || mmsi || name;
  if (!cacheKey) return res.json({ url: null });

  const cached = vesselPhotoCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 6 * 60 * 60 * 1000) {
    return res.json({ url: cached.url });
  }

  const queries = [];
  if (imo && imo.length >= 7) queries.push(`IMO ${imo}`);
  if (name && !name.startsWith('MMSI ') && name.length >= 4) {
    queries.push(`"${name}" ship OR yacht OR ferry`);
  }

  let foundUrl = null;
  for (const q of queries) {
    try {
      const apiUrl =
        `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6` +
        `&gsrsearch=${encodeURIComponent(q)}&gsrlimit=1&prop=imageinfo&iiprop=url&iiurlwidth=480&format=json`;
      const r = await fetch(apiUrl, { headers: { 'User-Agent': 'ViraAIS/1.0 (https://openwaters.io)' } });
      if (!r.ok) continue;
      const data = await r.json();
      const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
      const url = pages[0]?.imageinfo?.[0]?.thumburl || pages[0]?.imageinfo?.[0]?.url || null;
      if (url && /\.(jpe?g|png|webp)$/i.test(url)) {
        foundUrl = url;
        break;
      }
    } catch (_) {}
  }

  vesselPhotoCache.set(cacheKey, { url: foundUrl, ts: Date.now() });
  res.json({ url: foundUrl });
});

// Anchor alarm endpoints
app.post('/api/anchor/set', requireAdmin, (req, res) => {
  const radius = Math.max(15, Math.min(500, Number(req.body?.radiusMeters) || 45));
  const lat = typeof req.body?.lat === 'number' ? req.body.lat : state.position.lat;
  const lon = typeof req.body?.lon === 'number' ? req.body.lon : state.position.lon;
  const drift = Math.round(haversineMeters(lat, lon, state.position.lat, state.position.lon));

  state.anchor = {
    active: true,
    lat,
    lon,
    radiusMeters: radius,
    setAt: Date.now(),
    alarm: drift > radius,
    driftMeters: drift,
    acknowledged: false,
  };
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, anchor: state.anchor });
});

app.post('/api/anchor/radius', requireAdmin, (req, res) => {
  if (!state.anchor.active) return res.json({ ok: true, anchor: state.anchor });
  state.anchor.radiusMeters = Math.max(15, Math.min(500, Number(req.body?.radiusMeters) || 45));
  state.anchor.alarm = state.anchor.driftMeters > state.anchor.radiusMeters;
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, anchor: state.anchor });
});

app.post('/api/anchor/ack', requireAdmin, (_req, res) => {
  state.anchor.acknowledged = true;
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, anchor: state.anchor });
});

app.post('/api/anchor/clear', requireAdmin, (_req, res) => {
  state.anchor = {
    active: false,
    lat: null,
    lon: null,
    radiusMeters: state.anchor.radiusMeters || 45,
    setAt: null,
    alarm: false,
    driftMeters: 0,
    acknowledged: false,
  };
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, anchor: state.anchor });
});

// Simulation endpoints
app.post('/api/sim', requireAdmin, (req, res) => {
  if (req.body?.active) {
    startSimulation();
  } else {
    stopSimulation();
  }
  res.json({ ok: true, simActive });
});

// AIS config endpoints
app.get('/api/ais/area', async (req, res) => {
  try {
    if (state.aisConfig.mode === 'demo') {
      return res.json(aisService.getSnapshot());
    }
    const parts = String(req.query.bbox || '').split(',').map(Number);
    if (parts.length !== 4 || parts.some(Number.isNaN)) {
      return res.status(400).json({ error: 'Geçersiz bbox.' });
    }
    const vessels = await aisService.fetchAreaVessels(parts[0], parts[1], parts[2], parts[3]);
    res.json({
      mode: 'openwaters',
      status: 'connected',
      count: vessels.length,
      vessels,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/ais/config', requireAdmin, (req, res) => {
  const { mode, apiKey, radiusNM } = req.body || {};
  if (mode === 'demo' || mode === 'openwaters' || mode === 'aisstream') {
    state.aisConfig.mode = mode === 'demo' ? 'demo' : 'openwaters';
  }
  if (typeof apiKey === 'string') {
    state.aisConfig.apiKey = apiKey.trim();
  }
  if (radiusNM !== undefined) {
    state.aisConfig.radiusNM = Math.max(2, Math.min(50, Number(radiusNM) || 10));
  }
  aisService.configure(state.aisConfig);
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, ais: aisService.getSnapshot() });
});

// Voyage / Logbook endpoints
app.post('/api/voyages/start', requireAdmin, (req, res) => {
  if (state.activeVoyage) {
    return res.status(400).json({ error: 'Zaten aktif bir seyir kaydı var.' });
  }
  const title =
    (req.body?.title && String(req.body.title).trim()) ||
    `Seyir ${new Date().toLocaleDateString('tr-TR')}`;
  state.activeVoyage = {
    id: `v_${Date.now()}`,
    title: title.slice(0, 80),
    startedAt: Date.now(),
    endedAt: null,
    distanceNM: 0,
    maxSog: state.position.sog || 0,
    points: [
      {
        lat: state.position.lat,
        lon: state.position.lon,
        sog: state.position.sog,
        ts: Date.now(),
      },
    ],
    entries: [
      {
        ts: Date.now(),
        text: 'Seyir başlatıldı.',
        lat: state.position.lat,
        lon: state.position.lon,
      },
    ],
  };
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, activeVoyage: state.activeVoyage });
});

app.post('/api/voyages/note', requireAdmin, (req, res) => {
  if (!state.activeVoyage) {
    return res.status(400).json({ error: 'Not eklemek için önce seyir başlatın.' });
  }
  const text = String(req.body?.text || '').trim().slice(0, 280);
  if (!text) return res.status(400).json({ error: 'Not boş olamaz.' });
  state.activeVoyage.entries.unshift({
    ts: Date.now(),
    text,
    lat: state.position.lat,
    lon: state.position.lon,
  });
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, activeVoyage: state.activeVoyage });
});

app.post('/api/voyages/stop', requireAdmin, (_req, res) => {
  if (!state.activeVoyage) {
    return res.status(400).json({ error: 'Aktif seyir yok.' });
  }
  const v = state.activeVoyage;
  v.endedAt = Date.now();
  v.entries.unshift({
    ts: v.endedAt,
    text: `Seyir tamamlandı (${v.distanceNM.toFixed(2)} NM).`,
    lat: state.position.lat,
    lon: state.position.lon,
  });
  state.voyages.unshift(v);
  if (state.voyages.length > 50) state.voyages = state.voyages.slice(0, 50);
  state.activeVoyage = null;
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true, voyages: state.voyages });
});

app.delete('/api/voyages/:id', requireAdmin, (req, res) => {
  state.voyages = state.voyages.filter((v) => v.id !== req.params.id);
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({ ok: true });
});

app.get('/api/voyages/:id/gpx', (req, res) => {
  const voyage =
    (state.activeVoyage && state.activeVoyage.id === req.params.id
      ? state.activeVoyage
      : null) || state.voyages.find((v) => v.id === req.params.id);
  if (!voyage) return res.status(404).send('Seyir bulunamadı');

  const escapeXml = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const trkpts = voyage.points
    .map(
      (p) =>
        `      <trkpt lat="${p.lat}" lon="${p.lon}"><time>${new Date(
          p.ts
        ).toISOString()}</time></trkpt>`
    )
    .join('\n');

  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ViraAIS" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(voyage.title)}</name>
    <time>${new Date(voyage.startedAt).toISOString()}</time>
  </metadata>
  <trk>
    <name>${escapeXml(voyage.title)}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;

  res.setHeader('Content-Type', 'application/gpx+xml; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="vira-ais-${voyage.id}.gpx"`
  );
  res.send(gpx);
});

// Share link endpoints
app.post('/api/share', requireAdmin, (req, res) => {
  if (typeof req.body?.enabled === 'boolean') {
    state.shareEnabled = req.body.enabled;
  }
  if (req.body?.regenerate) {
    state.shareToken = generateShareToken();
  }
  scheduleSave(state);
  broadcast('state', getPublicState(false));
  res.json({
    ok: true,
    shareEnabled: state.shareEnabled,
    shareToken: state.shareToken,
  });
});

// Wind & Marine Forecast endpoint (Open-Meteo)
app.get('/api/weather', async (req, res) => {
  try {
    const lat = req.query.lat !== undefined ? Number(req.query.lat) : state.position.lat;
    const lon = req.query.lon !== undefined ? Number(req.query.lon) : state.position.lon;
    const model = req.query.model ? String(req.query.model) : 'best_match';
    if (Number.isNaN(lat) || Number.isNaN(lon)) {
      return res.status(400).json({ error: 'Geçersiz koordinat.' });
    }
    const data = await fetchWeatherAndMarine(lat, lon, model);
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- WebSocket handling ---

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const shareParam = url.searchParams.get('share');
  const pinParam = url.searchParams.get('pin') || '';
  if (shareParam) {
    if (!state.shareEnabled || shareParam !== state.shareToken) {
      ws.send(
        JSON.stringify({
          type: 'error',
          payload: 'Paylaşım bağlantısı geçersiz veya kapatılmış.',
        })
      );
      ws.close();
      return;
    }
    ws.readOnly = true;
  } else if (ADMIN_PIN && pinParam !== ADMIN_PIN) {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.close();
    return;
  } else {
    ws.readOnly = false;
  }

  ws.send(JSON.stringify({ type: 'state', payload: getPublicState(ws.readOnly) }));

  ws.on('message', (raw) => {
    if (ws.readOnly) return;
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'position' && msg.payload) {
        if (simActive && msg.payload.source === 'gps') {
          stopSimulation();
        }
        updatePosition(msg.payload);
      }
    } catch (_) {}
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n⛵ ViraAIS sunucusu çalışıyor: http://localhost:${PORT}\n`);
});
