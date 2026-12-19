const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_STATE = {
  boat: {
    name: 'S/Y Vira',
    mmsi: '271000421',
    callsign: 'TC4VIR',
    type: 'Yelkenli / Sailing',
    lengthM: 11.4,
    beamM: 3.8,
  },
  // Default starting position: Marmaris
  position: {
    lat: 36.851,
    lon: 28.2795,
    sog: 0.0, // knots
    cog: 180, // degrees
    heading: 180,
    accuracy: 5,
    source: 'default',
    timestamp: Date.now(),
  },
  track: [], // recent live track points [{lat, lon, sog, cog, ts}]
  anchor: {
    active: false,
    lat: null,
    lon: null,
    radiusMeters: 45,
    setAt: null,
    alarm: false,
    driftMeters: 0,
    acknowledged: false,
  },
  activeVoyage: null,
  voyages: [],
  shareToken: crypto.randomBytes(6).toString('hex'),
  shareEnabled: true,
  aisConfig: {
    mode: 'openwaters', // 'openwaters' | 'demo'
    apiKey: process.env.AISSTREAM_API_KEY || '',
    radiusNM: 10,
  },
};

function loadStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(STORE_PATH)) {
      const initial = structuredClone(DEFAULT_STATE);
      if (process.env.AISSTREAM_API_KEY) {
        initial.aisConfig.mode = 'aisstream';
        initial.aisConfig.apiKey = process.env.AISSTREAM_API_KEY;
      }
      saveStoreSync(initial);
      return initial;
    }
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...structuredClone(DEFAULT_STATE),
      ...parsed,
      boat: { ...DEFAULT_STATE.boat, ...(parsed.boat || {}) },
      position: { ...DEFAULT_STATE.position, ...(parsed.position || {}) },
      anchor: { ...DEFAULT_STATE.anchor, ...(parsed.anchor || {}) },
      aisConfig: {
        ...DEFAULT_STATE.aisConfig,
        ...(parsed.aisConfig || {}),
        apiKey:
          (parsed.aisConfig && parsed.aisConfig.apiKey) ||
          process.env.AISSTREAM_API_KEY ||
          '',
      },
    };
  } catch (err) {
    console.error('[store] Failed to load store.json, using defaults:', err.message);
    return structuredClone(DEFAULT_STATE);
  }
}

let saveTimer = null;

function saveStoreSync(state) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpPath = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function scheduleSave(state) {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      saveStoreSync(state);
    } catch (err) {
      console.error('[store] Save error:', err.message);
    }
  }, 800);
}

function generateShareToken() {
  return crypto.randomBytes(6).toString('hex');
}

module.exports = {
  loadStore,
  scheduleSave,
  saveStoreSync,
  generateShareToken,
};
