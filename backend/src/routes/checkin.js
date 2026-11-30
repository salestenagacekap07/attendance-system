const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../db');
const { distanceMeters, isWithinGeofence } = require('../geofence');
const { reverseGeocode } = require('../geocode');

const router = express.Router();

function formatWaDigits(raw) {
  if (!raw) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '60' + digits.slice(1);
  return digits;
}

/**
 * POST /checkin
 * body: { employee_code, latitude, longitude, photo }
 *
 * Flow:
 *  1. Look up the cleaner and their assigned site.
 *  2. Verify photo is provided.
 *  3. Compute distance to the site and whether it's within the geofence.
 *  4. Create a checkin record (pending) with photo_data.
 *  5. If within geofence, notify the site's PIC via WhatsApp with the photo & approval link.
 */
router.post('/checkin', async (req, res) => {
  const { employee_code, latitude, longitude, photo, device_id } = req.body;
  const action_type = (req.body.action_type || req.body.type || 'time_in').toLowerCase() === 'time_out' ? 'time_out' : 'time_in';
  const typeText = action_type === 'time_out' ? 'Time Out' : 'Time In';
  const typeLabel = action_type === 'time_out' ? 'TIME OUT 🔴' : 'TIME IN 🟢';
  const cleanDeviceId = typeof device_id === 'string' && device_id.trim().length > 0 ? device_id.trim() : null;

  if (!employee_code || latitude === undefined || longitude === undefined) {
    return res.status(400).json({ error: 'employee_code, latitude, longitude are required' });
  }

  if (!photo) {
    return res.status(400).json({ error: 'Live photo is required to prevent clocking in for others.' });
  }

  const lat = Number(latitude);
  const lon = Number(longitude);
  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return res.status(400).json({ error: 'latitude/longitude must be numbers' });
  }

  let client;
  try {
    client = await pool.connect();
    const cleanerResult = await client.query(
      `SELECT c.id AS cleaner_id, c.name AS cleaner_name, c.employee_code, c.worker_type,
              s.id AS site_id, s.name AS site_name, COALESCE(s.site_type, 'external') AS site_type,
              s.latitude AS site_lat, s.longitude AS site_lon, s.radius_meters
       FROM cleaners c
       JOIN sites s ON s.id = c.site_id
       WHERE UPPER(c.employee_code) = UPPER($1)`,
      [String(employee_code).trim()]
    );

    if (cleanerResult.rows.length === 0) {
      return res.status(404).json({ error: 'Unknown employee_code' });
    }

    const cleaner = cleanerResult.rows[0];
    const isInternal = String(cleaner.site_type || 'external').toLowerCase() === 'internal';
    const hasSiteCoords = cleaner.site_lat !== null && cleaner.site_lat !== undefined && cleaner.site_lon !== null && cleaner.site_lon !== undefined;

    let dist = 0;
    let within = true;
    if (!isInternal && hasSiteCoords) {
      dist = distanceMeters(lat, lon, cleaner.site_lat, cleaner.site_lon);
      within = isWithinGeofence(dist, cleaner.radius_meters);
    }

    const token = uuidv4();

    // Reverse geocode exact live address (Timemark-style) for Internal sites (and as helpful metadata)
    let locationAddress = null;
    if (isInternal) {
      locationAddress = await reverseGeocode(lat, lon, 4000);
    }

    // Notify every PIC configured for this site.
    const picResult = await client.query(
      `SELECT id, name, whatsapp_number FROM pics WHERE site_id = $1 ORDER BY id`,
      [cleaner.site_id]
    );
    const pics = picResult.rows;

    const insertResult = await client.query(
      `INSERT INTO checkins
         (cleaner_id, site_id, latitude, longitude, distance_meters, within_geofence, status, approval_token, pic_id, photo_data, action_type, device_id, location_address)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10, $11, $12)
       RETURNING id, created_at`,
      [cleaner.cleaner_id, cleaner.site_id, lat, lon, dist, within, token, pics.length > 0 ? pics[0].id : null, photo, action_type, cleanDeviceId, locationAddress]
    );

    const checkinId = insertResult.rows[0].id;

    if (!within) {
      return res.status(400).json({
        checkin_id: checkinId,
        action_type,
        status: 'pending',
        within_geofence: false,
        distance_meters: Math.round(dist),
        error: `${typeText} Failed: You are ${Math.round(dist)}m from ${cleaner.site_name}, outside the allowed ${cleaner.radius_meters}m range. Please move closer and retry.`,
      });
    }

    const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://attendance-system-rbay.onrender.com').replace(/\/+$/, '');
    const approvalUrl = `${baseUrl}/approve.html?token=${token}`;
    const formattedTime = new Date().toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur' });
    const latStr = lat.toFixed(6);
    const lonStr = lon.toFixed(6);
    const mapsUrl = `https://maps.google.com/?q=${latStr},${lonStr}`;

    const waMessage = isInternal
      ? `🔔 *INTERNAL ATTENDANCE APPROVAL* [${typeLabel}]\n\n` +
        `👤 *Staff:* ${cleaner.cleaner_name} (${cleaner.employee_code || employee_code})${cleaner.worker_type ? ` — ${cleaner.worker_type}` : ''}\n` +
        `🏢 *Company:* ${cleaner.site_name} (Internal)\n` +
        `⏱️ *Action:* ${typeText}\n` +
        `🕒 *Time:* ${formattedTime}\n` +
        `📍 *Location:* ${locationAddress || `${latStr}, ${lonStr}`}\n` +
        `🌐 *GPS:* ${latStr}, ${lonStr}\n` +
        `🗺️ *Map:* ${mapsUrl}\n\n` +
        `👉 *Click here to view selfie & APPROVE:*\n${approvalUrl}\n\n` +
        `_Please tap the link to review selfie, address, and verify attendance._`
      : `🔔 *ATTENDANCE APPROVAL NEEDED* [${typeLabel}]\n\n` +
        `👤 *Cleaner:* ${cleaner.cleaner_name} (${cleaner.employee_code || employee_code})\n` +
        `📍 *Site:* ${cleaner.site_name}\n` +
        `⏱️ *Action:* ${typeText}\n` +
        `🕒 *Time:* ${formattedTime}\n\n` +
        `👉 *Click here to view selfie & APPROVE:*\n${approvalUrl}\n\n` +
        `_Please tap the link to review selfie and verify attendance._`;

    const picList = pics.map((pic) => {
      const cleanPhone = formatWaDigits(pic.whatsapp_number);
      return {
        id: pic.id,
        name: pic.name,
        whatsapp_number: pic.whatsapp_number,
        clean_number: cleanPhone,
        share_url: `https://wa.me/${cleanPhone}?text=${encodeURIComponent(waMessage)}`,
      };
    });

    if (pics.length === 0) {
      return res.status(200).json({
        checkin_id: checkinId,
        action_type,
        status: 'pending',
        within_geofence: true,
        distance_meters: Math.round(dist),
        site_name: cleaner.site_name,
        site_type: isInternal ? 'internal' : 'external',
        cleaner_name: cleaner.cleaner_name,
        worker_type: cleaner.worker_type,
        employee_code: cleaner.employee_code || employee_code,
        latitude: lat,
        longitude: lon,
        location_address: locationAddress,
        maps_url: mapsUrl,
        approval_url: approvalUrl,
        pics: [],
        message: `${typeText} recorded, but no PIC is currently configured for ${cleaner.site_name} in Operations.`,
      });
    }

    return res.status(200).json({
      checkin_id: checkinId,
      action_type,
      status: 'pending',
      within_geofence: true,
      distance_meters: Math.round(dist),
      site_name: cleaner.site_name,
      site_type: isInternal ? 'internal' : 'external',
      cleaner_name: cleaner.cleaner_name,
      worker_type: cleaner.worker_type,
      employee_code: cleaner.employee_code || employee_code,
      latitude: lat,
      longitude: lon,
      location_address: locationAddress,
      maps_url: mapsUrl,
      approval_url: approvalUrl,
      pics: picList,
      message: `${typeText} recorded at ${cleaner.site_name}! Please send verification to PIC.`,
    });
  } catch (err) {
    console.error('Error in /checkin', err);
    const isDbConnError = err.code === 'ECONNREFUSED' || !process.env.DATABASE_URL;
    return res.status(500).json({
      error: isDbConnError
        ? 'Database connection failed. Please configure DATABASE_URL in Render environment variables.'
        : 'Internal server error: ' + err.message,
    });
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
