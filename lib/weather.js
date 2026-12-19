// Free Open-Meteo Wind + Marine Wave Forecast service (no API key required)
// Supports model switching: best_match, ecmwf_ifs025, icon_seamless, gfs_seamless (7 days / 168h)

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map();

const MODELS = {
  best_match: { id: 'best_match', label: 'Otomatik', detail: 'En Yüksek Çözünürlük' },
  ecmwf_ifs025: { id: 'ecmwf_ifs025', label: 'ECMWF', detail: 'ECMWF IFS 0.25°' },
  icon_seamless: { id: 'icon_seamless', label: 'ICON', detail: 'DWD ICON-EU (7 km)' },
  gfs_seamless: { id: 'gfs_seamless', label: 'GFS', detail: 'NOAA GFS' },
};

const TURKISH_WINDS = [
  { name: 'Yıldız', abbr: 'N' },
  { name: 'Poyraz', abbr: 'NE' },
  { name: 'Gündoğusu', abbr: 'E' },
  { name: 'Keşişleme', abbr: 'SE' },
  { name: 'Kıble', abbr: 'S' },
  { name: 'Lodos', abbr: 'SW' },
  { name: 'Batı', abbr: 'W' },
  { name: 'Karayel', abbr: 'NW' },
];

function windNameTR(deg) {
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return TURKISH_WINDS[idx];
}

function toBeaufort(knots) {
  const limits = [1, 4, 7, 11, 17, 22, 28, 34, 41, 48, 56, 64];
  let b = 0;
  for (const lim of limits) {
    if (knots >= lim) b++;
    else break;
  }
  return b;
}

function beaufortLabelTR(b) {
  const labels = [
    'Sakin',
    'Hafif Esinti',
    'Hafif Rüzgar',
    'Tatlı Rüzgar',
    'Orta Rüzgar',
    'Fırtınamsı',
    'Kuvvetli',
    'Sert Rüzgar',
    'Fırtına',
    'Kuvvetli Fırtına',
    'Tam Fırtına',
    'Şiddetli Fırtına',
    'Kasırga',
  ];
  return labels[Math.min(b, labels.length - 1)];
}

function weatherCodeLabel(code) {
  const c = Number(code);
  if (c === 0) return { icon: '☀️', text: 'Açık' };
  if (c <= 2) return { icon: '⛅', text: 'Az Bulutlu' };
  if (c === 3) return { icon: '☁️', text: 'Bulutlu' };
  if (c === 45 || c === 48) return { icon: '🌫️', text: 'Sisli' };
  if (c >= 51 && c <= 67) return { icon: '🌧️', text: 'Yağmurlu' };
  if (c >= 71 && c <= 77) return { icon: '❄️', text: 'Karlı' };
  if (c >= 80 && c <= 82) return { icon: '🌦️', text: 'Sağanak' };
  if (c >= 95) return { icon: '⛈️', text: 'Gök Gürültülü' };
  return { icon: '🌤️', text: 'Parçalı Bulutlu' };
}

async function fetchWeatherAndMarine(lat, lon, requestedModel = 'best_match') {
  const modelDef = MODELS[requestedModel] || MODELS.best_match;
  const key = `${lat.toFixed(2)},${lon.toFixed(2)},${modelDef.id}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  const modelParam = modelDef.id === 'best_match' ? '' : `&models=${modelDef.id}`;
  const weatherUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&current=temperature_2m,pressure_msl,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&hourly=temperature_2m,pressure_msl,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&wind_speed_unit=kn&forecast_days=8&timezone=auto${modelParam}`;

  const marineUrl =
    `https://marine-api.open-meteo.com/v1/marine?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&current=wave_height,wave_direction,wave_period` +
    `&hourly=wave_height,wave_direction,wave_period` +
    `&forecast_days=7&timezone=auto`;

  const [wRes, mRes] = await Promise.allSettled([
    fetch(weatherUrl).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Weather HTTP ${r.status}`)))),
    fetch(marineUrl).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Marine HTTP ${r.status}`)))),
  ]);

  if (wRes.status !== 'fulfilled') {
    throw new Error(`Hava verisi alınamadı: ${wRes.reason?.message || 'Bilinmeyen hata'}`);
  }

  const w = wRes.value;
  const m = mRes.status === 'fulfilled' ? mRes.value : null;

  const curW = w.current || {};
  const curM = (m && m.current) || {};
  const curWindKn = Number((curW.wind_speed_10m || 0).toFixed(1));
  const curGustKn = Number((curW.wind_gusts_10m || curWindKn).toFixed(1));
  const curDir = Math.round(curW.wind_direction_10m || 0);
  const curWindInfo = windNameTR(curDir);
  const curBft = toBeaufort(curWindKn);
  const curCode = weatherCodeLabel(curW.weather_code);

  const current = {
    time: curW.time,
    windKn: curWindKn,
    gustKn: curGustKn,
    windDir: curDir,
    windName: curWindInfo.name,
    windAbbr: curWindInfo.abbr,
    beaufort: curBft,
    beaufortLabel: beaufortLabelTR(curBft),
    tempC: curW.temperature_2m !== undefined && curW.temperature_2m !== null ? Number(curW.temperature_2m.toFixed(1)) : null,
    pressureHpa: curW.pressure_msl !== undefined && curW.pressure_msl !== null ? Math.round(curW.pressure_msl) : null,
    weatherIcon: curCode.icon,
    weatherText: curCode.text,
    waveHeightM: typeof curM.wave_height === 'number' ? Number(curM.wave_height.toFixed(2)) : null,
    waveDir: typeof curM.wave_direction === 'number' ? Math.round(curM.wave_direction) : null,
    wavePeriodS: typeof curM.wave_period === 'number' ? Number(curM.wave_period.toFixed(1)) : null,
  };

  // Build next 7 days (up to 168 hours) from current hour
  const times = (w.hourly && w.hourly.time) || [];
  const marineTimesMap = new Map();
  if (m && m.hourly && Array.isArray(m.hourly.time)) {
    m.hourly.time.forEach((t, idx) => {
      marineTimesMap.set(t, {
        waveHeightM: m.hourly.wave_height?.[idx] ?? null,
        waveDir: m.hourly.wave_direction?.[idx] ?? null,
        wavePeriodS: m.hourly.wave_period?.[idx] ?? null,
      });
    });
  }

  const nowIsoPrefix = curW.time ? curW.time.slice(0, 13) : new Date().toISOString().slice(0, 13);
  let startIdx = times.findIndex((t) => t.slice(0, 13) >= nowIsoPrefix);
  if (startIdx < 0) startIdx = 0;

  const hourly = [];
  for (let i = startIdx; i < Math.min(times.length, startIdx + 169); i++) {
    const t = times[i];
    const rawSpd = w.hourly.wind_speed_10m?.[i];
    if (rawSpd === null || rawSpd === undefined) continue;
    const spd = Number(rawSpd.toFixed(1));
    const rawGst = w.hourly.wind_gusts_10m?.[i];
    const gst = Number((rawGst !== null && rawGst !== undefined ? rawGst : spd).toFixed(1));
    const dir = Math.round(w.hourly.wind_direction_10m?.[i] || 0);
    const wInfo = windNameTR(dir);
    const bft = toBeaufort(spd);
    const code = weatherCodeLabel(w.hourly.weather_code?.[i]);
    const mar = marineTimesMap.get(t) || {};
    const rawTemp = w.hourly.temperature_2m?.[i];
    const rawPress = w.hourly.pressure_msl?.[i];

    hourly.push({
      time: t,
      offsetHours: i - startIdx,
      windKn: spd,
      gustKn: gst,
      windDir: dir,
      windName: wInfo.name,
      windAbbr: wInfo.abbr,
      beaufort: bft,
      beaufortLabel: beaufortLabelTR(bft),
      tempC: rawTemp !== null && rawTemp !== undefined ? Number(rawTemp.toFixed(1)) : null,
      pressureHpa: rawPress !== null && rawPress !== undefined ? Math.round(rawPress) : null,
      weatherIcon: code.icon,
      weatherText: code.text,
      waveHeightM: typeof mar.waveHeightM === 'number' ? Number(mar.waveHeightM.toFixed(2)) : null,
      waveDir: typeof mar.waveDir === 'number' ? Math.round(mar.waveDir) : null,
      wavePeriodS: typeof mar.wavePeriodS === 'number' ? Number(mar.wavePeriodS.toFixed(1)) : null,
    });
  }

  const data = {
    lat: Number(lat.toFixed(4)),
    lon: Number(lon.toFixed(4)),
    model: modelDef.id,
    modelLabel: modelDef.label,
    modelDetail: modelDef.detail,
    updatedAt: Date.now(),
    current,
    hourly,
  };

  cache.set(key, { fetchedAt: Date.now(), data });
  return data;
}

module.exports = { fetchWeatherAndMarine, MODELS };
