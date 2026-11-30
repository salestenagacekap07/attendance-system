/**
 * Reverse geocoding helper (Timemark-style readable address from GPS lat/lon).
 * Uses OpenStreetMap Nominatim (free, no API key required) with a strict timeout
 * and graceful fallback so clock-in/out never blocks or fails if unreachable.
 */

function formatReadableAddress(data) {
  if (!data) return null;
  const addr = data.address || {};

  // Build concise, Malaysian Timemark-style street/area/city/postcode/state address
  const parts = [];
  const building = addr.building || addr.amenity || addr.shop || addr.office || addr.mall;
  const roadLine = [addr.house_number, addr.road || addr.pedestrian || addr.residential].filter(Boolean).join(' ').trim();
  const area = addr.suburb || addr.neighbourhood || addr.quarter || addr.village || addr.town;
  const city = addr.city || addr.municipality || addr.county || addr.district;
  const state = addr.state;
  const postcode = addr.postcode;

  if (building && building !== roadLine) parts.push(building);
  if (roadLine) parts.push(roadLine);
  if (area && !parts.includes(area)) parts.push(area);
  if (postcode || city) {
    const cityBlock = [postcode, city].filter(Boolean).join(' ').trim();
    if (cityBlock && !parts.includes(cityBlock)) parts.push(cityBlock);
  }
  if (state && !parts.some((p) => p.toLowerCase().includes(state.toLowerCase()))) {
    parts.push(state);
  }

  if (parts.length >= 2) {
    return parts.join(', ');
  }
  if (data.display_name && typeof data.display_name === 'string') {
    return data.display_name.trim();
  }
  return parts[0] || null;
}

async function reverseGeocode(lat, lon, timeoutMs = 4000) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLon)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(numLat)}&lon=${encodeURIComponent(numLon)}&zoom=18&addressdetails=1`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'TenagaCekapAttendancePortal/1.0 (ops-attendance)',
        'Accept-Language': 'en,ms'
      },
      signal: controller.signal
    });
    if (!res.ok) return null;
    const json = await res.json();
    return formatReadableAddress(json);
  } catch (err) {
    // Non-fatal: fall back cleanly to lat/lon coordinates
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { reverseGeocode, formatReadableAddress };
