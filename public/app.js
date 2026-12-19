(() => {
  'use strict';

  const urlParams = new URLSearchParams(window.location.search);
  const shareParam = urlParams.get('share');
  let adminPin = localStorage.getItem('vira_admin_pin') || '';

  let state = null;
  let ws = null;
  let followBoat = false;
  let initialCentered = false;
  let activePanel = null;
  let gpsWatchId = null;
  let wakeLock = null;
  let alarmAudioCtx = null;
  let alarmBeepInterval = null;
  let baseLayerIndex = 0;
  let weatherData = null;
  let selectedForecastIdx = 0;
  let selectedWeatherModel = 'best_match';
  let lastWeatherCoords = null;
  let windLayerVisible = true;
  let activeWindSlot = null;

  // Keep floating controls cleanly below top bar on all devices (iPhone safe area, 2-row header, etc.)
  function syncTopBarLayout() {
    const topBar = document.querySelector('.top-bar');
    if (!topBar) return;
    const bottom = Math.ceil(topBar.getBoundingClientRect().bottom) + 10;
    const controls = document.querySelector('.map-controls');
    if (controls) controls.style.top = `${bottom}px`;
    const routeBar = document.getElementById('routeBar');
    if (routeBar) routeBar.style.top = `${bottom}px`;
    const alarm = document.getElementById('anchorAlarmBanner');
    if (alarm) alarm.style.top = `${bottom}px`;
  }
  window.addEventListener('resize', syncTopBarLayout);
  setTimeout(syncTopBarLayout, 50);

  // --- Map Setup ---
  const map = L.map('map', {
    zoomControl: false,
    attributionControl: false,
    inertia: false,
    wheelPxPerZoomLevel: 120,
    zoomDelta: 0.5,
    zoomSnap: 0.5,
  }).setView([40.9685, 29.0325], 13);

  L.control.attribution({ position: 'topright', prefix: false }).addTo(map);

  const baseLayers = [
    {
      name: 'Koyu Deniz',
      layer: L.tileLayer(
        'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        {
          maxZoom: 19,
          className: 'dark-marine-tiles',
          attribution: '© OpenStreetMap, OpenSeaMap',
        }
      ),
    },
    {
      name: 'Deniz / Batimetri',
      layer: L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 16, attribution: '© Esri Ocean, OpenSeaMap' }
      ),
    },
    {
      name: 'Uydu',
      layer: L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 18, attribution: '© Esri, OpenSeaMap' }
      ),
    },
  ];
  baseLayers[0].layer.addTo(map);

  const seamarkLayer = L.tileLayer(
    'https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png',
    { maxZoom: 18, opacity: 0.9 }
  ).addTo(map);
  let seamarkVisible = true;

  let viewportAisTimer = null;
  let lastViewportAis = null;

  async function fetchViewportAis() {
    if (!state || state.ais?.mode === 'demo') return;
    const b = map.getBounds();
    // Avoid huge world-scale queries when zoomed way out
    if (map.getZoom() < 8) return;
    const padLat = (b.getNorth() - b.getSouth()) * 0.15;
    const padLon = (b.getEast() - b.getWest()) * 0.15;
    const bbox = [
      (b.getSouth() - padLat).toFixed(4),
      (b.getWest() - padLon).toFixed(4),
      (b.getNorth() + padLat).toFixed(4),
      (b.getEast() + padLon).toFixed(4),
    ].join(',');
    try {
      const res = await fetch(`/api/ais/area?bbox=${bbox}`);
      if (!res.ok) return;
      const data = await res.json();
      lastViewportAis = data;
      renderAis(data);
    } catch (_) {}
  }

  map.on('dragstart zoomstart', () => {
    followBoat = false;
    document.getElementById('btnFollow').classList.remove('active');
  });

  map.on('moveend', () => {
    clearTimeout(viewportAisTimer);
    viewportAisTimer = setTimeout(() => {
      fetchViewportAis();
      const c = map.getCenter();
      loadWeather(false, c.lat, c.lng);
    }, 450);
  });

  // --- Map Overlays ---
  let ownMarker = null;
  let ownVectorLine = L.polyline([], {
    color: '#22d3ee',
    weight: 2,
    dashArray: '5, 6',
    opacity: 0.85,
  }).addTo(map);

  let liveTrackLine = L.polyline([], {
    color: '#38bdf8',
    weight: 3,
    opacity: 0.8,
  }).addTo(map);

  let pastVoyageLine = L.polyline([], {
    color: '#f59e0b',
    weight: 3.5,
    dashArray: '8, 6',
    opacity: 0.9,
  }).addTo(map);

  let anchorCircle = null;
  let anchorPin = null;
  let anchorLine = null;

  const vesselMarkers = new Map(); // mmsi -> { marker, vector }

  // --- Helpers ---
  function formatDDM(value, isLat) {
    const dir = isLat ? (value >= 0 ? 'N' : 'S') : value >= 0 ? 'E' : 'W';
    const abs = Math.abs(value);
    const deg = Math.floor(abs);
    const min = (abs - deg) * 60;
    const padDeg = String(deg).padStart(isLat ? 2 : 3, '0');
    return `${padDeg}°${min.toFixed(2).padStart(5, '0')}'${dir}`;
  }

  function moveLatLon(lat, lon, bearingDeg, distMeters) {
    const R = 6371000;
    const δ = distMeters / R;
    const θ = (bearingDeg * Math.PI) / 180;
    const φ1 = (lat * Math.PI) / 180;
    const λ1 = (lon * Math.PI) / 180;
    const φ2 = Math.asin(
      Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ)
    );
    const λ2 =
      λ1 +
      Math.atan2(
        Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
        Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2)
      );
    return [(φ2 * 180) / Math.PI, (((λ2 * 180) / Math.PI + 540) % 360) - 180];
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function vesselColor(cat) {
    switch (cat) {
      case 'tanker': return '#ef4444';
      case 'cargo': return '#f59e0b';
      case 'passenger': return '#3b82f6';
      case 'sailing': return '#10b981';
      case 'pleasure': return '#34d399';
      case 'fishing': return '#06b6d4';
      case 'special': return '#a855f7';
      default: return '#94a3b8';
    }
  }

  function createOwnBoatIcon(heading) {
    return L.divIcon({
      className: 'own-boat-icon',
      iconSize: [38, 38],
      iconAnchor: [19, 19],
      html: `<svg width="38" height="38" viewBox="0 0 34 34" style="transform:rotate(${heading || 0}deg);filter:drop-shadow(0 0 6px rgba(34,211,238,0.85));cursor:pointer;">
        <path d="M17 2 L27 29 L17 23 L7 29 Z" fill="#22d3ee" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>
      </svg>`,
    });
  }

  function createVesselIcon(heading, color, isDanger) {
    return L.divIcon({
      className: 'ais-vessel-icon',
      iconSize: [32, 32],
      iconAnchor: [16, 16],
      html: `<svg width="32" height="32" viewBox="0 0 26 26" style="transform:rotate(${heading || 0}deg);filter:drop-shadow(0 0 ${isDanger ? 8 : 3}px ${isDanger ? '#ef4444' : 'rgba(0,0,0,0.7)'});cursor:pointer;">
        <path d="M13 2 L21 22 L13 18 L5 22 Z" fill="${color}" stroke="${isDanger ? '#ffffff' : '#06111e'}" stroke-width="1.6" stroke-linejoin="round"/>
      </svg>`,
    });
  }

  const POPUP_OPTIONS = {
    autoPan: true,
    autoPanPaddingTopLeft: L.point(20, 96),
    autoPanPaddingBottomRight: L.point(64, 150),
  };

  function updateOpenPopupSilently(marker, html) {
    if (!marker || !marker.isPopupOpen()) return;
    const popup = marker.getPopup();
    if (popup && popup._contentNode) {
      popup._contentNode.innerHTML = html;
    }
  }

  const vesselPhotoUrls = new Map();

  function buildOwnPopupHtml() {
    if (!state || !state.position) return '';
    const p = state.position;
    const photoHtml = state.hasBoatPhoto
      ? `<img class="popup-photo" src="/api/boat/photo?t=${state.boat.photoUpdatedAt || 1}" alt="${escapeHtml(state.boat.name)}" />`
      : '';
    return `
      ${photoHtml}
      <div class="popup-title">⛵ ${escapeHtml(state.boat.name)}</div>
      <div>${escapeHtml(state.boat.type)} • MMSI ${escapeHtml(state.boat.mmsi || '-')}</div>
      <div class="popup-grid">
        <span>Hız (SOG):</span><strong>${p.sog.toFixed(1)} kn</strong>
        <span>Rota (COG):</span><strong>${String(p.cog).padStart(3, '0')}°</strong>
        <span>Boy / En:</span><strong>${state.boat.lengthM}m / ${state.boat.beamM}m</strong>
      </div>
    `;
  }

  function buildVesselPopupHtml(v) {
    const photoUrl = vesselPhotoUrls.get(v.mmsi);
    const photoHtml = photoUrl
      ? `<img class="popup-photo" src="${escapeHtml(photoUrl)}" alt="${escapeHtml(v.name)}" onerror="this.style.display='none'" />`
      : '';
    return `
      ${photoHtml}
      <div class="popup-title">${escapeHtml(v.name)}</div>
      <div>${escapeHtml(v.categoryLabel)} • MMSI ${escapeHtml(v.mmsi)}</div>
      <div class="popup-grid">
        <span>Mesafe:</span><strong>${v.distanceNM} NM (${v.bearing}°)</strong>
        <span>Hız / Rota:</span><strong>${v.sog} kn / ${v.cog}°</strong>
        <span>Boy:</span><strong>${v.length ? `${v.length} m` : '-'}</strong>
        <span>Hedef:</span><strong>${escapeHtml(v.destination || '-')}</strong>
        <span>CPA / TCPA:</span><strong>${v.cpaNM !== null ? `${v.cpaNM} NM / ${v.tcpaMin} dk` : '-'}</strong>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <a class="popup-photo-link" href="https://www.marinetraffic.com/en/ais/details/ships/mmsi:${encodeURIComponent(v.mmsi)}" target="_blank" rel="noopener">📷 MarineTraffic</a>
        <a class="popup-photo-link" href="https://www.vesselfinder.com/?mmsi=${encodeURIComponent(v.mmsi)}" target="_blank" rel="noopener">🚢 VesselFinder</a>
      </div>
    `;
  }

  async function ensureVesselPhoto(entry) {
    const v = entry.vessel;
    if (!v || vesselPhotoUrls.has(v.mmsi)) return;
    vesselPhotoUrls.set(v.mmsi, null);
    try {
      const qs = new URLSearchParams({
        mmsi: v.mmsi || '',
        imo: v.imo ? String(v.imo) : '',
        name: v.name || '',
      });
      const res = await fetch(`/api/vessel-photo?${qs}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.url) {
        vesselPhotoUrls.set(v.mmsi, data.url);
        updateOpenPopupSilently(entry.marker, buildVesselPopupHtml(entry.vessel));
      }
    } catch (_) {}
  }

  // --- Audio Alarm (Web Audio API) ---
  function startAlarmSound() {
    if (alarmBeepInterval) return;
    const beep = () => {
      try {
        if (!alarmAudioCtx) {
          alarmAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        const osc = alarmAudioCtx.createOscillator();
        const gain = alarmAudioCtx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(820, alarmAudioCtx.currentTime);
        osc.frequency.setValueAtTime(620, alarmAudioCtx.currentTime + 0.18);
        gain.gain.setValueAtTime(0.18, alarmAudioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, alarmAudioCtx.currentTime + 0.45);
        osc.connect(gain);
        gain.connect(alarmAudioCtx.destination);
        osc.start();
        osc.stop(alarmAudioCtx.currentTime + 0.46);
      } catch (_) {}
    };
    beep();
    alarmBeepInterval = setInterval(beep, 1400);
  }

  function stopAlarmSound() {
    if (alarmBeepInterval) {
      clearInterval(alarmBeepInterval);
      alarmBeepInterval = null;
    }
  }

  // --- Render Functions ---
  function renderBoatAndTrack() {
    if (!state || !state.position) return;
    const p = state.position;
    const heading = p.heading || p.cog || 0;

    if (!ownMarker) {
      ownMarker = L.marker([p.lat, p.lon], {
        icon: createOwnBoatIcon(heading),
        zIndexOffset: 1000,
      }).addTo(map);
      ownMarker.bindPopup(() => buildOwnPopupHtml(), POPUP_OPTIONS);
    } else {
      ownMarker.setLatLng([p.lat, p.lon]);
      const el = ownMarker.getElement();
      const svg = el && el.querySelector('svg');
      if (svg) svg.style.transform = `rotate(${heading}deg)`;
      updateOpenPopupSilently(ownMarker, buildOwnPopupHtml());
    }

    // 5-minute predicted speed vector
    if (p.sog > 0.3) {
      const dist5Min = p.sog * 0.514444 * 300;
      const tip = moveLatLon(p.lat, p.lon, p.cog, dist5Min);
      ownVectorLine.setLatLngs([[p.lat, p.lon], tip]);
    } else {
      ownVectorLine.setLatLngs([]);
    }

    // Track polyline
    if (Array.isArray(state.track)) {
      liveTrackLine.setLatLngs(state.track.map((pt) => [pt.lat, pt.lon]));
    }

    if (!initialCentered) {
      initialCentered = true;
      map.setView([p.lat, p.lon], map.getZoom(), { animate: false });
    } else if (followBoat) {
      map.panTo([p.lat, p.lon], { animate: true, duration: 0.5 });
    }

    // Telemetry strip
    document.getElementById('boatNameDisplay').textContent = state.boat.name;
    document.getElementById('valSog').textContent = p.sog.toFixed(1);
    document.getElementById('valCog').textContent = String(p.cog).padStart(3, '0');
    document.getElementById('valCoords').textContent = `${formatDDM(p.lat, true)}  ${formatDDM(p.lon, false)}`;

    // Show battery % in status row when available (from Traccar Client)
    if (typeof p.battery === 'number') {
      const baseTxt = state.readOnly ? 'Canlı İzleme Bağlı' : 'Canlı Bağlı';
      document.getElementById('statusText').textContent = `${baseTxt} • 🔋 %${p.battery}`;
    }
  }

  function renderAnchor() {
    if (!state) return;
    const a = state.anchor;
    const p = state.position;

    if (a.active && a.lat !== null && a.lon !== null) {
      const color = a.alarm ? '#ef4444' : '#10b981';
      if (!anchorCircle) {
        anchorCircle = L.circle([a.lat, a.lon], {
          radius: a.radiusMeters,
          color,
          fillColor: color,
          fillOpacity: 0.12,
          weight: 2,
          dashArray: '6, 6',
        }).addTo(map);
      } else {
        anchorCircle.setLatLng([a.lat, a.lon]);
        anchorCircle.setRadius(a.radiusMeters);
        anchorCircle.setStyle({ color, fillColor: color });
      }

      if (!anchorPin) {
        anchorPin = L.marker([a.lat, a.lon], {
          icon: L.divIcon({
            className: 'anchor-pin',
            iconSize: [26, 26],
            iconAnchor: [13, 13],
            html: '<div style="font-size:20px;text-shadow:0 2px 6px #000;">⚓</div>',
          }),
        }).addTo(map);
      } else {
        anchorPin.setLatLng([a.lat, a.lon]);
      }

      if (!anchorLine) {
        anchorLine = L.polyline([[a.lat, a.lon], [p.lat, p.lon]], {
          color,
          weight: 2,
          dashArray: '3, 5',
        }).addTo(map);
      } else {
        anchorLine.setLatLngs([[a.lat, a.lon], [p.lat, p.lon]]);
        anchorLine.setStyle({ color });
      }

      // Telemetry + panel
      const valEl = document.getElementById('valAnchor');
      valEl.textContent = `${a.driftMeters}m / ${a.radiusMeters}m`;
      valEl.style.color = a.alarm ? '#ef4444' : '#10b981';

      document.getElementById('anchorStatusText').textContent = a.alarm
        ? 'ALARM! Çapa Tarıyor'
        : 'Aktif (Güvende)';
      document.getElementById('anchorStatusText').style.color = a.alarm ? '#ef4444' : '#10b981';

      const driftBox = document.getElementById('anchorDriftBox');
      driftBox.classList.remove('hidden');
      driftBox.classList.toggle('danger', a.alarm);
      document.getElementById('anchorDriftVal').textContent = a.driftMeters;

      document.getElementById('btnDropAnchor').classList.add('hidden');
      document.getElementById('btnLiftAnchor').classList.remove('hidden');

      const banner = document.getElementById('anchorAlarmBanner');
      if (a.alarm) {
        banner.classList.remove('hidden');
        document.getElementById('alarmDetail').textContent =
          `Sapma: ${a.driftMeters} m (Limit: ${a.radiusMeters} m)`;
        if (!a.acknowledged) {
          startAlarmSound();
        } else {
          stopAlarmSound();
        }
      } else {
        banner.classList.add('hidden');
        stopAlarmSound();
      }
    } else {
      if (anchorCircle) { map.removeLayer(anchorCircle); anchorCircle = null; }
      if (anchorPin) { map.removeLayer(anchorPin); anchorPin = null; }
      if (anchorLine) { map.removeLayer(anchorLine); anchorLine = null; }
      document.getElementById('valAnchor').textContent = 'Pasif';
      document.getElementById('valAnchor').style.color = '';
      document.getElementById('anchorStatusText').textContent = 'Pasif';
      document.getElementById('anchorStatusText').style.color = '';
      document.getElementById('anchorDriftBox').classList.add('hidden');
      document.getElementById('btnDropAnchor').classList.remove('hidden');
      document.getElementById('btnLiftAnchor').classList.add('hidden');
      document.getElementById('anchorAlarmBanner').classList.add('hidden');
      stopAlarmSound();
    }

    document.getElementById('anchorRadiusInput').value = a.radiusMeters;
    document.getElementById('anchorRadiusLabel').textContent = `${a.radiusMeters} m`;
  }

  function renderAis(ais) {
    if (!ais) return;
    document.getElementById('aisCountBadge').textContent = ais.count;
    document.getElementById('aisListCount').textContent = `${ais.count} gemi`;
    document.getElementById('aisModeTag').textContent = ais.mode === 'openwaters' ? 'CANLI' : 'DEMO';

    const statusMap = {
      demo: 'Demo AIS Trafiği (Test Modu)',
      connecting: 'Open Waters AIS bağlanıyor...',
      connected: 'Open Waters Canlı Bağlı (Ücretsiz)',
      reconnecting: 'Yeniden bağlanıyor...',
      error: `Hata: ${ais.lastError || 'Bağlantı başarısız'}`,
    };
    document.getElementById('aisStatusText').textContent = statusMap[ais.status] || ais.status;
    document.getElementById('btnAisDemo').classList.toggle('active', ais.mode === 'demo');
    document.getElementById('btnAisLive').classList.toggle('active', ais.mode === 'openwaters');

    const seen = new Set();
    const listHtml = [];

    for (const v of ais.vessels) {
      seen.add(v.mmsi);
      const color = vesselColor(v.category);
      const isClose = v.cpaNM !== null && v.cpaNM < 0.5 && v.tcpaMin > 0 && v.tcpaMin < 20;

      let entry = vesselMarkers.get(v.mmsi);
      const heading = v.heading || v.cog || 0;
      if (!entry) {
        const icon = createVesselIcon(heading, color, isClose);
        const marker = L.marker([v.lat, v.lon], { icon }).addTo(map);
        const vector = L.polyline([], {
          color,
          weight: 1.5,
          dashArray: '4, 5',
          opacity: 0.7,
        }).addTo(map);
        entry = { marker, vector, vessel: v };
        marker.bindPopup(() => buildVesselPopupHtml(entry.vessel), POPUP_OPTIONS);
        marker.on('popupopen', () => ensureVesselPhoto(entry));
        vesselMarkers.set(v.mmsi, entry);
      } else {
        entry.vessel = v;
        entry.marker.setLatLng([v.lat, v.lon]);
        const el = entry.marker.getElement();
        const svg = el && el.querySelector('svg');
        if (svg) svg.style.transform = `rotate(${heading}deg)`;
        updateOpenPopupSilently(entry.marker, buildVesselPopupHtml(v));
      }

      if (v.sog > 0.5) {
        const tip = moveLatLon(v.lat, v.lon, v.cog, v.sog * 0.514444 * 300);
        entry.vector.setLatLngs([[v.lat, v.lon], tip]);
      } else {
        entry.vector.setLatLngs([]);
      }

      listHtml.push(`
        <div class="vessel-item" data-mmsi="${v.mmsi}" data-lat="${v.lat}" data-lon="${v.lon}">
          <div class="vessel-top">
            <div class="vessel-name">
              <span style="width:9px;height:9px;border-radius:50%;background:${color};display:inline-block;"></span>
              ${escapeHtml(v.name)}
            </div>
            <span class="pill">${v.distanceNM} NM</span>
          </div>
          <div class="vessel-meta">
            <span>${escapeHtml(v.categoryLabel)}</span>
            <span>${v.sog} kn • ${v.cog}°</span>
            ${isClose ? `<span class="cpa-warn">CPA ${v.cpaNM} NM (${v.tcpaMin}dk)</span>` : ''}
          </div>
        </div>
      `);
    }

    for (const [mmsi, entry] of vesselMarkers.entries()) {
      if (!seen.has(mmsi)) {
        map.removeLayer(entry.marker);
        map.removeLayer(entry.vector);
        vesselMarkers.delete(mmsi);
      }
    }

    const listEl = document.getElementById('aisVesselList');
    listEl.innerHTML =
      listHtml.length > 0
        ? listHtml.join('')
        : '<div class="hint" style="text-align:center;">Yakında AIS hedefi bulunamadı.</div>';
  }

  function renderLogbook() {
    if (!state || state.readOnly) return;
    const active = state.activeVoyage;
    document.getElementById('voyageIdleBox').classList.toggle('hidden', Boolean(active));
    document.getElementById('voyageActiveBox').classList.toggle('hidden', !active);

    if (active) {
      document.getElementById('activeVoyageTitle').textContent = active.title;
      document.getElementById('activeVoyageStats').textContent =
        `${active.distanceNM.toFixed(2)} NM • Maks ${active.maxSog.toFixed(1)} kn`;
      document.getElementById('activeVoyageEntries').innerHTML = active.entries
        .map(
          (e) => `<div class="log-entry">
            <span>${escapeHtml(e.text)}</span>
            <span class="muted">${new Date(e.ts).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}</span>
          </div>`
        )
        .join('');
    }

    const listEl = document.getElementById('pastVoyagesList');
    if (!state.voyages || state.voyages.length === 0) {
      listEl.innerHTML = '<div class="hint" style="text-align:center;">Henüz kaydedilmiş seyir yok.</div>';
      return;
    }

    listEl.innerHTML = state.voyages
      .map((v) => {
        const dateStr = new Date(v.startedAt).toLocaleString('tr-TR', {
          day: '2-digit',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        });
        return `
          <div class="voyage-item">
            <div class="vessel-top">
              <strong>${escapeHtml(v.title)}</strong>
              <span class="pill">${v.distanceNM.toFixed(2)} NM</span>
            </div>
            <div class="vessel-meta">
              <span>${dateStr}</span>
              <span>Maks ${v.maxSog.toFixed(1)} kn</span>
              <span>${v.points.length} nokta</span>
            </div>
            <div class="voyage-actions">
              <button class="link-btn" data-show-voyage="${v.id}">Haritada Göster</button>
              <a class="link-btn" href="/api/voyages/${v.id}/gpx" download>GPX İndir</a>
              <button class="link-btn" style="color:#f87171;" data-del-voyage="${v.id}">Sil</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderSettings() {
    if (!state || state.readOnly) return;
    document.getElementById('shareToggle').checked = Boolean(state.shareEnabled);
    const shareUrl = `${window.location.origin}/?share=${state.shareToken}`;
    document.getElementById('shareUrlInput').value = shareUrl;
    document.getElementById('traccarUrlInput').value = `${window.location.origin}/api/traccar`;
    document.getElementById('traccarIdInput').value = state.traccarDeviceId || state.boat.mmsi || 'vira1';

    document.getElementById('inputBoatName').value = state.boat.name || '';
    document.getElementById('inputBoatMmsi').value = state.boat.mmsi || '';
    document.getElementById('inputBoatCallsign').value = state.boat.callsign || '';
    document.getElementById('inputBoatType').value = state.boat.type || '';
    document.getElementById('inputBoatLength').value = state.boat.lengthM || '';
    document.getElementById('inputBoatBeam').value = state.boat.beamM || '';

    const wrap = document.getElementById('boatPhotoPreviewWrap');
    const delBtn = document.getElementById('btnDeleteBoatPhoto');
    if (state.hasBoatPhoto) {
      document.getElementById('boatPhotoPreview').src = `/api/boat/photo?t=${state.boat.photoUpdatedAt || 1}`;
      wrap.classList.remove('hidden');
      delBtn.classList.remove('hidden');
    } else {
      wrap.classList.add('hidden');
      delBtn.classList.add('hidden');
    }

    document.getElementById('btnSim').classList.toggle('active', Boolean(state.simActive));
  }

  // --- Weather & Wind Forecast (with direct client-side Open-Meteo fallback if server IP is rate-limited) ---
  const TR_WINDS = [
    { name: 'Yıldız', abbr: 'N' }, { name: 'Poyraz', abbr: 'NE' },
    { name: 'Gündoğusu', abbr: 'E' }, { name: 'Keşişleme', abbr: 'SE' },
    { name: 'Kıble', abbr: 'S' }, { name: 'Lodos', abbr: 'SW' },
    { name: 'Batı', abbr: 'W' }, { name: 'Karayel', abbr: 'NW' },
  ];
  const MODEL_META = {
    best_match: { label: 'Otomatik', detail: 'En Yüksek Çözünürlük' },
    ecmwf_ifs025: { label: 'ECMWF', detail: 'ECMWF IFS 0.25°' },
    icon_seamless: { label: 'ICON', detail: 'DWD ICON-EU (7 km)' },
    gfs_seamless: { label: 'GFS', detail: 'NOAA GFS' },
  };
  function clientWindTR(deg) { return TR_WINDS[Math.round((((deg % 360) + 360) % 360) / 45) % 8]; }
  function clientBeaufort(kn) {
    const lims = [1, 4, 7, 11, 17, 22, 28, 34, 41, 48, 56, 64];
    let b = 0; for (const l of lims) { if (kn >= l) b++; else break; } return b;
  }
  function clientBftLabel(b) {
    return ['Sakin','Hafif Esinti','Hafif Rüzgar','Tatlı Rüzgar','Orta Rüzgar','Fırtınamsı','Kuvvetli','Sert Rüzgar','Fırtına','Kuvvetli Fırtına','Tam Fırtına','Şiddetli Fırtına','Kasırga'][Math.min(b, 12)];
  }
  function clientWeatherCode(c) {
    const n = Number(c);
    if (n === 0) return { icon: '☀️', text: 'Açık' };
    if (n <= 2) return { icon: '⛅', text: 'Az Bulutlu' };
    if (n === 3) return { icon: '☁️', text: 'Bulutlu' };
    if (n === 45 || n === 48) return { icon: '🌫️', text: 'Sisli' };
    if (n >= 51 && n <= 67) return { icon: '🌧️', text: 'Yağmurlu' };
    if (n >= 80 && n <= 82) return { icon: '🌦️', text: 'Sağanak' };
    if (n >= 95) return { icon: '⛈️', text: 'Gök Gürültülü' };
    return { icon: '🌤️', text: 'Parçalı Bulutlu' };
  }

  async function fetchWeatherDirectClient(lat, lon, model) {
    const mParam = model === 'best_match' ? '' : `&models=${encodeURIComponent(model)}`;
    const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=temperature_2m,pressure_msl,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m&hourly=temperature_2m,pressure_msl,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn&forecast_days=8&timezone=auto${mParam}`;
    const mUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=wave_height,wave_direction,wave_period&hourly=wave_height,wave_direction,wave_period&forecast_days=7&timezone=auto`;
    const [wRes, mRes] = await Promise.allSettled([
      fetch(wUrl).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))),
      fetch(mUrl).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))),
    ]);
    if (wRes.status !== 'fulfilled') throw new Error('Open-Meteo erişilemedi');
    const w = wRes.value;
    const m = mRes.status === 'fulfilled' ? mRes.value : null;
    const cw = w.current || {};
    const cm = (m && m.current) || {};
    const wKn = Number((cw.wind_speed_10m || 0).toFixed(1));
    const gKn = Number((cw.wind_gusts_10m || wKn).toFixed(1));
    const wDir = Math.round(cw.wind_direction_10m || 0);
    const wInfo = clientWindTR(wDir);
    const bft = clientBeaufort(wKn);
    const wc = clientWeatherCode(cw.weather_code);
    const current = {
      time: cw.time, windKn: wKn, gustKn: gKn, windDir: wDir,
      windName: wInfo.name, windAbbr: wInfo.abbr, beaufort: bft, beaufortLabel: clientBftLabel(bft),
      tempC: cw.temperature_2m != null ? Number(cw.temperature_2m.toFixed(1)) : null,
      pressureHpa: cw.pressure_msl != null ? Math.round(cw.pressure_msl) : null,
      weatherIcon: wc.icon, weatherText: wc.text,
      waveHeightM: typeof cm.wave_height === 'number' ? Number(cm.wave_height.toFixed(2)) : null,
      waveDir: typeof cm.wave_direction === 'number' ? Math.round(cm.wave_direction) : null,
      wavePeriodS: typeof cm.wave_period === 'number' ? Number(cm.wave_period.toFixed(1)) : null,
    };
    const mMap = new Map();
    if (m && m.hourly && Array.isArray(m.hourly.time)) {
      m.hourly.time.forEach((t, idx) => mMap.set(t, {
        waveHeightM: m.hourly.wave_height?.[idx] ?? null,
        wavePeriodS: m.hourly.wave_period?.[idx] ?? null,
      }));
    }
    const times = (w.hourly && w.hourly.time) || [];
    const prefix = cw.time ? cw.time.slice(0, 13) : new Date().toISOString().slice(0, 13);
    let sIdx = times.findIndex((t) => t.slice(0, 13) >= prefix);
    if (sIdx < 0) sIdx = 0;
    const hourly = [];
    for (let i = sIdx; i < Math.min(times.length, sIdx + 169); i++) {
      const sp = w.hourly.wind_speed_10m?.[i];
      if (sp == null) continue;
      const spd = Number(sp.toFixed(1));
      const gst = Number((w.hourly.wind_gusts_10m?.[i] ?? spd).toFixed(1));
      const dir = Math.round(w.hourly.wind_direction_10m?.[i] || 0);
      const wi = clientWindTR(dir);
      const bf = clientBeaufort(spd);
      const cd = clientWeatherCode(w.hourly.weather_code?.[i]);
      const mar = mMap.get(times[i]) || {};
      hourly.push({
        time: times[i], offsetHours: i - sIdx, windKn: spd, gustKn: gst, windDir: dir,
        windName: wi.name, windAbbr: wi.abbr, beaufort: bf, beaufortLabel: clientBftLabel(bf),
        tempC: w.hourly.temperature_2m?.[i] != null ? Number(w.hourly.temperature_2m[i].toFixed(1)) : null,
        pressureHpa: w.hourly.pressure_msl?.[i] != null ? Math.round(w.hourly.pressure_msl[i]) : null,
        weatherIcon: cd.icon, weatherText: cd.text,
        waveHeightM: typeof mar.waveHeightM === 'number' ? Number(mar.waveHeightM.toFixed(2)) : null,
        wavePeriodS: typeof mar.wavePeriodS === 'number' ? Number(mar.wavePeriodS.toFixed(1)) : null,
      });
    }
    const meta = MODEL_META[model] || MODEL_META.best_match;
    return { lat, lon, model, modelLabel: meta.label, modelDetail: meta.detail, current, hourly };
  }

  function windIntensityColor(kn) {
    if (kn < 8) return '#10b981';
    if (kn < 15) return '#22d3ee';
    if (kn < 22) return '#f59e0b';
    return '#ef4444';
  }

  function formatForecastTime(isoStr, offsetHours) {
    if (!isoStr) return 'Şimdi';
    const d = new Date(isoStr);
    if (offsetHours === 0) return 'Şimdi';
    const day = d.toLocaleDateString('tr-TR', { weekday: 'short' });
    const hm = d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
    return `${day} ${hm}`;
  }

  async function loadWeather(force = false, customLat = null, customLon = null) {
    if (!state || !state.position) return;
    const lat = customLat !== null ? customLat : state.position.lat;
    const lon = customLon !== null ? customLon : state.position.lon;
    if (
      !force &&
      lastWeatherCoords &&
      Math.hypot(lat - lastWeatherCoords.lat, lon - lastWeatherCoords.lon) < 0.12 &&
      weatherData
    ) {
      return;
    }
    try {
      // Fetch directly from Open-Meteo in the browser (uses user's own IP, avoids shared cloud IP 429s)
      weatherData = await fetchWeatherDirectClient(lat, lon, selectedWeatherModel);
      lastWeatherCoords = { lat, lon };
      renderWeather();
    } catch (_) {
      try {
        const res = await fetch(`/api/weather?lat=${lat}&lon=${lon}&model=${encodeURIComponent(selectedWeatherModel)}`);
        if (!res.ok) throw new Error('Hava verisi alınamadı');
        weatherData = await res.json();
        lastWeatherCoords = { lat, lon };
        renderWeather();
      } catch (err) {
        console.warn('[weather]', err.message);
        document.getElementById('valWind').textContent = 'Veri yok';
      }
    }
  }

  function renderWeather() {
    if (!weatherData) return;
    const cur = weatherData.current;

    // Update bottom telemetry HUD with current live wind
    const hudArrow = document.getElementById('hudWindArrow');
    // Wind direction is where wind comes FROM; arrow points where it blows TO (dir)
    hudArrow.style.transform = `rotate(${cur.windDir}deg)`;
    hudArrow.style.color = windIntensityColor(cur.windKn);
    document.getElementById('valWind').textContent = `${cur.windKn} kn ${cur.windName}`;

    // Selected forecast slot (0 = now, 1..48 = future hours)
    const hourly = weatherData.hourly || [];
    const slider = document.getElementById('windTimeSlider');
    slider.max = Math.max(0, hourly.length - 1);
    if (selectedForecastIdx >= hourly.length) selectedForecastIdx = 0;
    slider.value = selectedForecastIdx;

    const slot = selectedForecastIdx === 0 ? cur : hourly[selectedForecastIdx] || cur;
    activeWindSlot = slot;
    const offsetH = selectedForecastIdx;
    const labelStr =
      offsetH === 0
        ? 'Şimdi (Anlık)'
        : `+${offsetH} saat (${formatForecastTime(slot.time, offsetH)})`;

    document.getElementById('weatherTimeBadge').textContent =
      offsetH === 0 ? 'ANLIK DURUM' : `TAHMİN • +${offsetH} SAAT`;
    document.getElementById('windSliderLabel').textContent = labelStr;
    document.getElementById('weatherMainTitle').textContent =
      `${slot.weatherIcon} ${slot.windName} (${slot.windDir}°)`;
    document.getElementById('weatherSubTitle').textContent =
      `Bofor ${slot.beaufort} (${slot.beaufortLabel}) • ${slot.weatherText}`;

    // Rotate compass arrow (arrow starts at top=N and points down=S when 0°, so rotating by windDir shows wind coming FROM windDir)
    const compassGroup = document.getElementById('compassWindGroup');
    compassGroup.setAttribute('transform', `rotate(${slot.windDir} 50 50)`);

    const spdColor = windIntensityColor(slot.windKn);
    const spdEl = document.getElementById('wValSpeed');
    spdEl.textContent = `${slot.windKn} kn`;
    spdEl.style.color = spdColor;

    document.getElementById('wValGust').textContent = `${slot.gustKn} kn`;
    document.getElementById('wValWave').textContent =
      slot.waveHeightM !== null
        ? `${slot.waveHeightM} m${slot.wavePeriodS ? ` (${slot.wavePeriodS}s)` : ''}`
        : '—';
    document.getElementById('wValPress').textContent =
      `${slot.pressureHpa ?? '--'} hPa / ${slot.tempC ?? '--'}°C`;

    document.getElementById('weatherModelInfo').textContent =
      weatherData.modelDetail || weatherData.modelLabel || 'Otomatik';

    // Forecast list: every 3h for first 48h, then every 6h up to 7 days (168h)
    const listEl = document.getElementById('weatherForecastList');
    const rows = [];
    for (let i = 0; i < hourly.length; i += i < 48 ? 3 : 6) {
      const h = hourly[i];
      const pct = Math.min(100, Math.round((h.windKn / 35) * 100));
      const col = windIntensityColor(h.windKn);
      const isSelected = Math.abs(selectedForecastIdx - i) <= (i < 48 ? 1 : 2);
      const offsetLabel =
        i === 0 ? 'Şimdi' : i < 48 ? `+${i}s` : `+${Math.round(i / 24)}g`;
      rows.push(`
        <div class="forecast-row ${isSelected ? 'selected' : ''}" data-hour-idx="${i}">
          <div class="f-time">
            <strong>${offsetLabel}</strong><br/>
            <span class="muted">${formatForecastTime(h.time, i)}</span>
          </div>
          <div style="text-align:center;">
            <span class="wind-arrow" style="transform:rotate(${h.windDir}deg);color:${col};font-size:17px;">↓</span>
          </div>
          <div class="f-bar-wrap">
            <div class="f-meta">
              <span style="color:${col};font-weight:700;">${h.windKn} kn</span>
              <span class="muted">${h.windName} • G:${h.gustKn}</span>
            </div>
            <div class="f-bar-bg">
              <div class="f-bar-fill" style="width:${pct}%;background:${col};"></div>
            </div>
          </div>
          <div class="f-wave">
            ${h.waveHeightM !== null ? `🌊 ${h.waveHeightM}m` : `${h.weatherIcon}`}
          </div>
        </div>
      `);
    }
    listEl.innerHTML = rows.join('');
  }

  function applyFullState(newState) {
    state = newState;
    if (state.readOnly) {
      document.getElementById('readOnlyBadge').classList.remove('hidden');
      document.querySelectorAll('.owner-only').forEach((el) => el.classList.add('hidden'));
    }
    renderBoatAndTrack();
    renderAnchor();
    renderAis(state.ais);
    renderLogbook();
    renderSettings();
    loadWeather();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- API & WebSocket ---
  async function apiPost(url, body = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (adminPin) headers['x-admin-pin'] = adminPin;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (res.status === 401 && data.authRequired) {
      document.getElementById('pinModal').classList.remove('hidden');
      throw new Error('Yönetici PIN kodu gerekli.');
    }
    if (!res.ok) throw new Error(data.error || 'İşlem başarısız');
    return data;
  }

  function connectWS() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams();
    if (shareParam) params.set('share', shareParam);
    else if (adminPin) params.set('pin', adminPin);
    const qs = params.toString() ? `?${params.toString()}` : '';
    ws = new WebSocket(`${proto}//${window.location.host}${qs}`);

    const dot = document.getElementById('wsDot');
    const txt = document.getElementById('statusText');

    ws.onopen = () => {
      dot.className = 'dot dot-ok';
      txt.textContent = shareParam ? 'Canlı İzleme Bağlı' : 'Canlı Bağlı';
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'auth_required') {
          document.getElementById('pinModal').classList.remove('hidden');
          dot.className = 'dot dot-warn';
          txt.textContent = 'PIN Girişi Gerekli';
          return;
        }
        if (msg.type === 'state') {
          document.getElementById('pinModal').classList.add('hidden');
          applyFullState(msg.payload);
        } else if (msg.type === 'telemetry' && state) {
          state.position = msg.payload.position;
          state.anchor = msg.payload.anchor;
          if (msg.payload.activeVoyage !== undefined) {
            state.activeVoyage = msg.payload.activeVoyage;
          }
          state.track.push({
            lat: state.position.lat,
            lon: state.position.lon,
            sog: state.position.sog,
            cog: state.position.cog,
            ts: state.position.timestamp,
          });
          if (state.track.length > 1500) state.track.shift();
          renderBoatAndTrack();
          renderAnchor();
          renderLogbook();
        } else if (msg.type === 'ais' && state) {
          state.ais = msg.payload;
          // Only overwrite viewport ships if user is viewing near own boat or in demo mode
          if (msg.payload.mode === 'demo' || !lastViewportAis) {
            renderAis(state.ais);
          } else {
            fetchViewportAis();
          }
        } else if (msg.type === 'error') {
          dot.className = 'dot dot-err';
          txt.textContent = msg.payload;
          showToast(msg.payload);
        }
      } catch (_) {}
    };

    ws.onclose = () => {
      dot.className = 'dot dot-warn';
      txt.textContent = 'Yeniden bağlanıyor...';
      setTimeout(connectWS, 3000);
    };
  }

  // --- Phone/Tablet GPS Transmitter ---
  async function toggleGpsTransmitter() {
    const btn = document.getElementById('btnGps');
    const lbl = document.getElementById('btnGpsLabel');

    if (gpsWatchId !== null) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
      if (wakeLock) {
        try { await wakeLock.release(); } catch (_) {}
        wakeLock = null;
      }
      btn.classList.remove('transmitting');
      lbl.textContent = 'GPS Yayınla';
      showToast('GPS yayını durduruldu.');
      return;
    }

    if (!('geolocation' in navigator)) {
      showToast('Bu cihazda GPS / konum servisi desteklenmiyor.');
      return;
    }

    btn.classList.add('transmitting');
    lbl.textContent = 'GPS Yayında';
    showToast('Cihaz GPS konumu yayınlanıyor...');

    if ('wakeLock' in navigator) {
      try { wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
    }

    gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const c = pos.coords;
        const sogKnots = typeof c.speed === 'number' && c.speed >= 0 ? c.speed * 1.943844 : 0;
        const payload = {
          lat: c.latitude,
          lon: c.longitude,
          sog: Number(sogKnots.toFixed(1)),
          cog: typeof c.heading === 'number' && !Number.isNaN(c.heading) ? Math.round(c.heading) : undefined,
          heading: typeof c.heading === 'number' && !Number.isNaN(c.heading) ? Math.round(c.heading) : undefined,
          accuracy: c.accuracy,
          source: 'gps',
        };
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'position', payload }));
        } else {
          apiPost('/api/position', payload).catch(() => {});
        }
      },
      (err) => {
        showToast(`GPS hatası: ${err.message}`);
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
  }

  // --- Drawer Logic ---
  const PANEL_TITLES = {
    weather: '💨 Rüzgar & 7 Günlük Tahmin',
    anchor: '⚓ Çapa Alarmı',
    ais: '📡 Çevredeki AIS Gemileri',
    logbook: '📓 Seyir Defteri',
    settings: '🔗 Paylaşım & Tekne Ayarları',
  };

  function openPanel(name) {
    const drawer = document.getElementById('drawer');
    if (activePanel === name) {
      closePanel();
      return;
    }
    activePanel = name;
    document.getElementById('drawerTitle').textContent = PANEL_TITLES[name] || '';
    document.querySelectorAll('.panel-body').forEach((p) => p.classList.add('hidden'));
    document.getElementById(`panel-${name}`).classList.remove('hidden');
    drawer.classList.remove('hidden');

    document.querySelectorAll('.dock-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.panel === name);
    });
  }

  function closePanel() {
    activePanel = null;
    document.getElementById('drawer').classList.add('hidden');
    document.querySelectorAll('.dock-btn').forEach((b) => b.classList.remove('active'));
  }

  // --- Event Listeners ---
  document.querySelectorAll('.dock-btn').forEach((btn) => {
    btn.addEventListener('click', () => openPanel(btn.dataset.panel));
  });
  document.getElementById('btnCloseDrawer').addEventListener('click', closePanel);

  document.getElementById('btnGps').addEventListener('click', toggleGpsTransmitter);

  document.getElementById('btnSim').addEventListener('click', async () => {
    try {
      const next = !(state && state.simActive);
      await apiPost('/api/sim', { active: next });
      showToast(next ? 'Seyir simülasyonu başlatıldı.' : 'Simülasyon durduruldu.');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btnNight').addEventListener('click', () => {
    document.body.classList.toggle('night-mode');
    showToast(
      document.body.classList.contains('night-mode')
        ? 'Gece görüş modu açık'
        : 'Normal mod açık'
    );
  });

  document.getElementById('btnFollow').addEventListener('click', () => {
    followBoat = true;
    document.getElementById('btnFollow').classList.add('active');
    if (state && state.position) {
      map.setView([state.position.lat, state.position.lon], Math.max(map.getZoom(), 14));
      loadWeather(false, state.position.lat, state.position.lon);
    }
  });

  document.getElementById('btnSeamark').addEventListener('click', (e) => {
    seamarkVisible = !seamarkVisible;
    if (seamarkVisible) seamarkLayer.addTo(map);
    else map.removeLayer(seamarkLayer);
    e.currentTarget.classList.toggle('active', seamarkVisible);
    showToast(seamarkVisible ? 'OpenSeaMap işaretleri açık' : 'OpenSeaMap işaretleri kapalı');
  });

  document.getElementById('btnWindLayer').addEventListener('click', (e) => {
    windLayerVisible = !windLayerVisible;
    e.currentTarget.classList.toggle('active', windLayerVisible);
    const canvas = document.getElementById('windCanvas');
    canvas.classList.toggle('hidden', !windLayerVisible);
    showToast(windLayerVisible ? 'Haritada rüzgar akışı açık' : 'Haritada rüzgar akışı kapalı');
  });

  document.getElementById('btnBaseLayer').addEventListener('click', () => {
    map.removeLayer(baseLayers[baseLayerIndex].layer);
    baseLayerIndex = (baseLayerIndex + 1) % baseLayers.length;
    baseLayers[baseLayerIndex].layer.addTo(map);
    if (seamarkVisible) seamarkLayer.bringToFront();
    showToast(`Harita: ${baseLayers[baseLayerIndex].name}`);
  });

  document.getElementById('btnClearTrack').addEventListener('click', async () => {
    await apiPost('/api/track/clear');
    showToast('Haritadaki iz temizlendi.');
  });

  // Weather controls
  document.getElementById('metricWind').addEventListener('click', () => openPanel('weather'));
  document.getElementById('weatherModelSelector').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-model]');
    if (!btn) return;
    selectedWeatherModel = btn.dataset.model;
    document.querySelectorAll('#weatherModelSelector .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    const c = map.getCenter();
    await loadWeather(true, c.lat, c.lng);
    showToast(`Model: ${btn.textContent}`);
  });
  document.getElementById('windTimeSlider').addEventListener('input', (e) => {
    selectedForecastIdx = Number(e.target.value);
    renderWeather();
  });
  document.getElementById('weatherForecastList').addEventListener('click', (e) => {
    const row = e.target.closest('.forecast-row');
    if (!row) return;
    selectedForecastIdx = Number(row.dataset.hourIdx);
    renderWeather();
  });
  document.getElementById('btnRefreshWeather').addEventListener('click', async () => {
    const c = map.getCenter();
    await loadWeather(true, c.lat, c.lng);
    showToast('Rüzgar ve deniz tahmini güncellendi.');
  });
  setInterval(() => loadWeather(true), 10 * 60 * 1000);

  // Anchor controls
  const radiusInput = document.getElementById('anchorRadiusInput');
  radiusInput.addEventListener('input', () => {
    document.getElementById('anchorRadiusLabel').textContent = `${radiusInput.value} m`;
  });
  radiusInput.addEventListener('change', async () => {
    if (state && state.anchor.active && !state.readOnly) {
      await apiPost('/api/anchor/radius', { radiusMeters: Number(radiusInput.value) });
    }
  });

  document.getElementById('btnDropAnchor').addEventListener('click', async () => {
    await apiPost('/api/anchor/set', { radiusMeters: Number(radiusInput.value) });
    showToast('Çapa alarmı kuruldu.');
  });

  document.getElementById('btnLiftAnchor').addEventListener('click', async () => {
    await apiPost('/api/anchor/clear');
    showToast('Çapa alarmı kapatıldı.');
  });

  document.getElementById('btnSilenceAlarm').addEventListener('click', async () => {
    await apiPost('/api/anchor/ack');
    stopAlarmSound();
    showToast('Alarm sesi susturuldu.');
  });

  // AIS controls
  document.getElementById('btnAisDemo').addEventListener('click', async () => {
    document.getElementById('aisKeyGroup').classList.add('hidden');
    await apiPost('/api/ais/config', { mode: 'demo' });
    showToast('Demo AIS trafiğine geçildi.');
  });

  document.getElementById('btnAisLive').addEventListener('click', async () => {
    document.getElementById('aisKeyGroup').classList.remove('hidden');
    await apiPost('/api/ais/config', { mode: 'openwaters' });
    showToast('Canlı Open Waters AIS bağlanıyor...');
  });

  document.getElementById('btnSaveAis').addEventListener('click', async () => {
    const key = document.getElementById('aisKeyInput').value.trim();
    await apiPost('/api/ais/config', { mode: 'openwaters', apiKey: key });
    document.getElementById('aisKeyInput').value = '';
    showToast('Open Waters AIS ayarları güncellendi.');
  });

  document.getElementById('aisVesselList').addEventListener('click', (e) => {
    const item = e.target.closest('.vessel-item');
    if (!item) return;
    const lat = Number(item.dataset.lat);
    const lon = Number(item.dataset.lon);
    const mmsi = item.dataset.mmsi;
    followBoat = false;
    document.getElementById('btnFollow').classList.remove('active');
    map.setView([lat, lon], Math.max(map.getZoom(), 14));
    const entry = vesselMarkers.get(mmsi);
    if (entry) entry.marker.openPopup();
  });

  // Logbook controls
  document.getElementById('btnStartVoyage').addEventListener('click', async () => {
    const title = document.getElementById('voyageTitleInput').value.trim();
    await apiPost('/api/voyages/start', { title });
    document.getElementById('voyageTitleInput').value = '';
    showToast('Seyir kaydı başlatıldı.');
  });

  document.getElementById('btnAddNote').addEventListener('click', async () => {
    const inp = document.getElementById('voyageNoteInput');
    if (!inp.value.trim()) return;
    await apiPost('/api/voyages/note', { text: inp.value.trim() });
    inp.value = '';
  });

  document.getElementById('btnStopVoyage').addEventListener('click', async () => {
    await apiPost('/api/voyages/stop');
    showToast('Seyir deftere kaydedildi.');
  });

  document.getElementById('pastVoyagesList').addEventListener('click', async (e) => {
    const showId = e.target.dataset.showVoyage;
    if (showId && state) {
      const v = state.voyages.find((x) => x.id === showId);
      if (v && v.points.length) {
        pastVoyageLine.setLatLngs(v.points.map((p) => [p.lat, p.lon]));
        map.fitBounds(pastVoyageLine.getBounds(), { padding: [50, 50] });
        document.getElementById('btnHidePastTrack').classList.remove('hidden');
        followBoat = false;
      }
      return;
    }
    const delId = e.target.dataset.delVoyage;
    if (delId) {
      const headers = adminPin ? { 'x-admin-pin': adminPin } : {};
      await fetch(`/api/voyages/${delId}`, { method: 'DELETE', headers });
      showToast('Seyir silindi.');
    }
  });

  document.getElementById('btnHidePastTrack').addEventListener('click', (e) => {
    pastVoyageLine.setLatLngs([]);
    e.currentTarget.classList.add('hidden');
  });

  // Share & Settings
  document.getElementById('shareToggle').addEventListener('change', async (e) => {
    await apiPost('/api/share', { enabled: e.target.checked });
    showToast(e.target.checked ? 'Canlı paylaşım açıldı.' : 'Canlı paylaşım kapatıldı.');
  });

  document.getElementById('btnCopyShare').addEventListener('click', async () => {
    const url = document.getElementById('shareUrlInput').value;
    try {
      await navigator.clipboard.writeText(url);
      showToast('Paylaşım linki kopyalandı!');
    } catch (_) {
      document.getElementById('shareUrlInput').select();
      document.execCommand('copy');
      showToast('Paylaşım linki kopyalandı!');
    }
  });

  document.getElementById('btnRegenShare').addEventListener('click', async () => {
    await apiPost('/api/share', { regenerate: true });
    showToast('Yeni paylaşım linki oluşturuldu.');
  });

  async function copyField(inputId, msg) {
    const el = document.getElementById(inputId);
    try {
      await navigator.clipboard.writeText(el.value);
    } catch (_) {
      el.select();
      document.execCommand('copy');
    }
    showToast(msg);
  }

  document.getElementById('btnCopyTraccarUrl').addEventListener('click', () =>
    copyField('traccarUrlInput', 'Traccar sunucu adresi kopyalandı!')
  );
  document.getElementById('btnCopyTraccarId').addEventListener('click', () =>
    copyField('traccarIdInput', 'Cihaz kimliği kopyalandı!')
  );

  async function copyTextDirect(text, msg) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(msg);
  }

  document.getElementById('btnTopCopyApp').addEventListener('click', () =>
    copyTextDirect(window.location.origin, 'Uygulama linki kopyalandı!')
  );
  document.getElementById('btnTopCopyShare').addEventListener('click', () => {
    const shareUrl = state?.shareToken
      ? `${window.location.origin}/?share=${state.shareToken}`
      : window.location.origin;
    copyTextDirect(shareUrl, 'Canlı izleme (salt-okunur) linki kopyalandı!');
  });

  document.getElementById('pinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pinVal = document.getElementById('pinInput').value.trim();
    const errEl = document.getElementById('pinError');
    errEl.textContent = '';
    try {
      const res = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: pinVal }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        errEl.textContent = data.error || 'PIN hatalı.';
        return;
      }
      adminPin = pinVal;
      localStorage.setItem('vira_admin_pin', adminPin);
      document.getElementById('pinInput').value = '';
      document.getElementById('pinModal').classList.add('hidden');
      if (ws) ws.close();
      connectWS();
      showToast('Giriş başarılı!');
    } catch (_) {
      errEl.textContent = 'Sunucuya bağlanılamadı.';
    }
  });

  document.getElementById('boatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiPost('/api/boat', {
      name: document.getElementById('inputBoatName').value,
      mmsi: document.getElementById('inputBoatMmsi').value,
      callsign: document.getElementById('inputBoatCallsign').value,
      type: document.getElementById('inputBoatType').value,
      lengthM: Number(document.getElementById('inputBoatLength').value),
      beamM: Number(document.getElementById('inputBoatBeam').value),
    });
    showToast('Tekne bilgileri güncellendi.');
  });

  // Own boat photo upload (resized to crisp JPEG on client)
  document.getElementById('boatPhotoInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        const maxW = 900;
        const scale = Math.min(1, maxW / img.width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        try {
          await apiPost('/api/boat/photo', { dataUrl });
          showToast('Tekne fotoğrafı yüklendi!');
        } catch (err) {
          showToast(err.message);
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  document.getElementById('btnDeleteBoatPhoto').addEventListener('click', async () => {
    const headers = adminPin ? { 'x-admin-pin': adminPin } : {};
    await fetch('/api/boat/photo', { method: 'DELETE', headers });
    showToast('Tekne fotoğrafı silindi.');
  });

  // --- Animated Wind Flow Canvas Overlay (Windy-style particles + grid arrows) ---
  const windCanvas = document.getElementById('windCanvas');
  const wCtx = windCanvas.getContext('2d');
  const particles = [];
  const PARTICLE_COUNT = 95;

  function resizeWindCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    windCanvas.width = Math.floor(window.innerWidth * dpr);
    windCanvas.height = Math.floor(window.innerHeight * dpr);
    wCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  resizeWindCanvas();
  window.addEventListener('resize', resizeWindCanvas);

  for (let i = 0; i < PARTICLE_COUNT; i++) {
    particles.push({
      x: Math.random() * window.innerWidth,
      y: Math.random() * window.innerHeight,
      age: Math.random() * 80,
      maxAge: 60 + Math.random() * 60,
    });
  }

  function animateWind() {
    requestAnimationFrame(animateWind);
    const W = window.innerWidth;
    const H = window.innerHeight;
    if (!windLayerVisible || !activeWindSlot) {
      wCtx.clearRect(0, 0, W, H);
      return;
    }

    // Fade previous trails gently
    wCtx.globalCompositeOperation = 'destination-in';
    wCtx.fillStyle = 'rgba(0, 0, 0, 0.88)';
    wCtx.fillRect(0, 0, W, H);
    wCtx.globalCompositeOperation = 'source-over';

    // Meteorological windDir is where wind comes FROM; particles move TOWARD (windDir + 180)
    const blowToRad = (((activeWindSlot.windDir + 180) % 360) * Math.PI) / 180;
    const speedPx = Math.max(0.7, Math.min(5.2, activeWindSlot.windKn * 0.22));
    const vx = Math.sin(blowToRad) * speedPx;
    const vy = -Math.cos(blowToRad) * speedPx;
    const color = windIntensityColor(activeWindSlot.windKn);

    wCtx.strokeStyle = color;
    wCtx.lineWidth = 1.6;
    wCtx.lineCap = 'round';
    wCtx.globalAlpha = 0.72;

    wCtx.beginPath();
    for (const p of particles) {
      const nx = p.x + vx;
      const ny = p.y + vy;
      wCtx.moveTo(p.x, p.y);
      wCtx.lineTo(nx, ny);
      p.x = nx;
      p.y = ny;
      p.age++;
      if (p.age > p.maxAge || p.x < -10 || p.x > W + 10 || p.y < -10 || p.y > H + 10) {
        p.x = Math.random() * W;
        p.y = Math.random() * H;
        p.age = 0;
      }
    }
    wCtx.stroke();

    // Subtle directional wind arrows & knot labels across map grid
    wCtx.globalAlpha = 0.55;
    wCtx.fillStyle = color;
    wCtx.font = '600 11px "JetBrains Mono", monospace';
    const stepX = Math.max(220, Math.floor(W / 4));
    const stepY = Math.max(190, Math.floor(H / 3));
    for (let gx = stepX * 0.5; gx < W - 40; gx += stepX) {
      for (let gy = stepY * 0.6; gy < H - 100; gy += stepY) {
        wCtx.save();
        wCtx.translate(gx, gy);
        wCtx.rotate(blowToRad);
        wCtx.beginPath();
        wCtx.moveTo(0, -10);
        wCtx.lineTo(5, 6);
        wCtx.lineTo(0, 2);
        wCtx.lineTo(-5, 6);
        wCtx.closePath();
        wCtx.fill();
        wCtx.restore();
        wCtx.fillText(`${activeWindSlot.windKn}kn`, gx + 10, gy + 4);
      }
    }
    wCtx.globalAlpha = 1;
  }
  requestAnimationFrame(animateWind);

  // --- Interactive Nautical Route Planner (Waypoints, NM, Bearing, ETA, GPX) ---
  let routeMode = false;
  let routeWaypoints = []; // [{ lat, lon, marker }]
  const ROUTE_SPEEDS = [5, 6, 8, 10, 12];
  let routeSpeedIdx = 1; // 6 kn default
  const routePolyline = L.polyline([], {
    color: '#fbbf24',
    weight: 3.5,
    dashArray: '8, 6',
    opacity: 0.95,
  }).addTo(map);

  function haversineNMClient(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
    return (2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))) / 1852;
  }

  function bearingDegClient(lat1, lon1, lat2, lon2) {
    const f1 = (lat1 * Math.PI) / 180;
    const f2 = (lat2 * Math.PI) / 180;
    const dl = ((lon2 - lon1) * Math.PI) / 180;
    const y = Math.sin(dl) * Math.cos(f2);
    const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
    return (Math.round((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
  }

  function updateRouteSummary() {
    routePolyline.setLatLngs(routeWaypoints.map((w) => [w.lat, w.lon]));
    let totalNM = 0;
    let lastBrg = null;
    for (let i = 1; i < routeWaypoints.length; i++) {
      const a = routeWaypoints[i - 1];
      const b = routeWaypoints[i];
      totalNM += haversineNMClient(a.lat, a.lon, b.lat, b.lon);
      lastBrg = bearingDegClient(a.lat, a.lon, b.lat, b.lon);
    }
    const speedKn = ROUTE_SPEEDS[routeSpeedIdx];
    const totalMin = Math.round((totalNM / speedKn) * 60);
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    const etaStr = hrs > 0 ? `${hrs}s ${mins}dk` : `${mins} dk`;

    document.getElementById('routeDistVal').textContent = `${totalNM.toFixed(2)} NM`;
    document.getElementById('routeEtaVal').textContent = `~${etaStr}`;
    document.getElementById('routeBrgVal').textContent = lastBrg !== null ? `${String(lastBrg).padStart(3, '0')}°` : '--°';
    document.getElementById('btnRouteSpeed').textContent = `${speedKn} kn`;

    // Re-number waypoint markers
    routeWaypoints.forEach((wp, idx) => {
      const el = wp.marker.getElement();
      if (el) el.textContent = idx + 1;
    });
  }

  function addWaypoint(lat, lon) {
    const idx = routeWaypoints.length + 1;
    const marker = L.marker([lat, lon], {
      draggable: true,
      icon: L.divIcon({
        className: 'wp-marker',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
        html: `${idx}`,
      }),
    }).addTo(map);
    const wp = { lat, lon, marker };
    marker.on('drag', (ev) => {
      const ll = ev.target.getLatLng();
      wp.lat = ll.lat;
      wp.lon = ll.lng;
      updateRouteSummary();
    });
    routeWaypoints.push(wp);
    updateRouteSummary();
  }

  function clearRoute() {
    routeWaypoints.forEach((wp) => map.removeLayer(wp.marker));
    routeWaypoints = [];
    updateRouteSummary();
  }

  function toggleRouteMode(forceState) {
    routeMode = typeof forceState === 'boolean' ? forceState : !routeMode;
    document.getElementById('btnRouteMode').classList.toggle('active', routeMode);
    document.getElementById('routeBar').classList.toggle('hidden', !routeMode && routeWaypoints.length === 0);
    map.getContainer().style.cursor = routeMode ? 'crosshair' : '';
    syncTopBarLayout();
    if (routeMode) {
      showToast('Rota çizimi açık: Haritaya dokunarak noktalar ekleyin.');
    }
  }

  map.on('click', (e) => {
    if (!routeMode) return;
    addWaypoint(e.latlng.lat, e.latlng.lng);
  });

  document.getElementById('btnRouteMode').addEventListener('click', () => toggleRouteMode());
  document.getElementById('btnRouteDone').addEventListener('click', () => toggleRouteMode(false));
  document.getElementById('btnRouteUndo').addEventListener('click', () => {
    const last = routeWaypoints.pop();
    if (last) map.removeLayer(last.marker);
    updateRouteSummary();
  });
  document.getElementById('btnRouteClear').addEventListener('click', () => {
    clearRoute();
    if (!routeMode) document.getElementById('routeBar').classList.add('hidden');
    showToast('Rota temizlendi.');
  });
  document.getElementById('btnRouteSpeed').addEventListener('click', () => {
    routeSpeedIdx = (routeSpeedIdx + 1) % ROUTE_SPEEDS.length;
    updateRouteSummary();
  });
  document.getElementById('btnRouteGpx').addEventListener('click', () => {
    if (routeWaypoints.length < 2) {
      showToast('GPX indirmek için en az 2 nokta ekleyin.');
      return;
    }
    const rtepts = routeWaypoints
      .map((w, i) => `    <rtept lat="${w.lat.toFixed(6)}" lon="${w.lon.toFixed(6)}"><name>WP${i + 1}</name></rtept>`)
      .join('\n');
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="ViraAIS" xmlns="http://www.topografix.com/GPX/1/1">\n  <rte>\n    <name>ViraAIS Rota</name>\n${rtepts}\n  </rte>\n</gpx>`;
    const blob = new Blob([gpx], { type: 'application/gpx+xml' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vira-ais-rota-${Date.now()}.gpx`;
    a.click();
    showToast('Rota GPX olarak indirildi.');
  });

  // Service Worker registration
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  connectWS();
})();
