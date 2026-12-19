// Maritime geospatial calculations (Haversine, bearing, destination point, CPA)

const EARTH_RADIUS_M = 6371000;
const METERS_PER_NM = 1852;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function haversineNM(lat1, lon1, lat2, lon2) {
  return haversineMeters(lat1, lon1, lat2, lon2) / METERS_PER_NM;
}

function bearingDegrees(lat1, lon1, lat2, lon2) {
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δλ = toRad(lon2 - lon1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x =
    Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function movePoint(lat, lon, bearingDeg, distanceMeters) {
  const δ = distanceMeters / EARTH_RADIUS_M;
  const θ = toRad(bearingDeg);
  const φ1 = toRad(lat);
  const λ1 = toRad(lon);

  const φ2 = Math.asin(
    Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ)
  );
  const λ2 =
    λ1 +
    Math.atan2(
      Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
      Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2)
    );

  return {
    lat: toDeg(φ2),
    lon: ((toDeg(λ2) + 540) % 360) - 180,
  };
}

// Estimate Closest Point of Approach (CPA in NM, TCPA in minutes)
function computeCPA(own, target) {
  if (!own || !target) return { cpaNM: null, tcpaMin: null };
  const latScale = Math.cos(toRad(own.lat));
  // Relative position in NM (East = x, North = y)
  const rx = (target.lon - own.lon) * 60 * latScale;
  const ry = (target.lat - own.lat) * 60;

  // Velocity vectors in knots (NM/hour)
  const ownCog = toRad(own.cog || 0);
  const ownSog = own.sog || 0;
  const vox = ownSog * Math.sin(ownCog);
  const voy = ownSog * Math.cos(ownCog);

  const tgtCog = toRad(target.cog || 0);
  const tgtSog = target.sog || 0;
  const vtx = tgtSog * Math.sin(tgtCog);
  const vty = tgtSog * Math.cos(tgtCog);

  const rvx = vtx - vox;
  const rvy = vty - voy;
  const rv2 = rvx * rvx + rvy * rvy;

  if (rv2 < 1e-6) {
    return { cpaNM: Math.hypot(rx, ry), tcpaMin: 0 };
  }

  const tcpaHours = -(rx * rvx + ry * rvy) / rv2;
  if (tcpaHours < 0) {
    return { cpaNM: Math.hypot(rx, ry), tcpaMin: 0 };
  }

  const cpaX = rx + rvx * tcpaHours;
  const cpaY = ry + rvy * tcpaHours;
  return {
    cpaNM: Math.hypot(cpaX, cpaY),
    tcpaMin: tcpaHours * 60,
  };
}

module.exports = {
  METERS_PER_NM,
  haversineMeters,
  haversineNM,
  bearingDegrees,
  movePoint,
  computeCPA,
};
