const express = require('express');
const nodemailer = require('nodemailer');
const ExcelJS = require('exceljs');
const { pool } = require('../db');
const { getDateDetails, parseWorkingDaysPattern } = require('../salaryCalculator');

const router = express.Router();

function safeTimeToMinutes(tStr) {
  if (!tStr || typeof tStr !== 'string' || !tStr.includes(':')) return null;
  const parts = tStr.trim().split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

/**
 * Calculates daily working hours EXCLUDING unpaid break time.
 * - Absent / Leave => 0h
 * - Present / OT / Half Day with both in_time & out_time => (out - in) - break (0 break for short Half Day <= 5h)
 * - Missing out_time => 0h with missing_out = true flag so OPS sees it clearly
 */
function calculateDailyNetHours(record, breakTimeMinutes = 60) {
  const status = record.status || 'Present';
  if (!['Present', 'OT', 'Half Day'].includes(status)) {
    return { gross_hours: 0, break_deducted_minutes: 0, net_hours_worked: 0, missing_out: false };
  }

  const inMin = safeTimeToMinutes(record.in_time);
  const outMinRaw = safeTimeToMinutes(record.out_time);

  if (inMin === null && outMinRaw === null) {
    return { gross_hours: 0, break_deducted_minutes: 0, net_hours_worked: 0, missing_out: false };
  }
  if (inMin !== null && outMinRaw === null) {
    return { gross_hours: 0, break_deducted_minutes: 0, net_hours_worked: 0, missing_out: true };
  }
  if (inMin === null && outMinRaw !== null) {
    return { gross_hours: 0, break_deducted_minutes: 0, net_hours_worked: 0, missing_out: true };
  }

  let outMin = outMinRaw;
  if (outMin < inMin) outMin += 24 * 60; // overnight shift support
  const grossMin = Math.max(0, outMin - inMin);
  const breakCfg = Math.max(0, Number(breakTimeMinutes) || 0);

  // Do not subtract a full lunch break on short Half Day shifts (<= 5 hours gross)
  const breakDeducted = (status === 'Half Day' && grossMin <= 5 * 60)
    ? 0
    : Math.min(grossMin, breakCfg);

  const netMin = Math.max(0, grossMin - breakDeducted);
  return {
    gross_hours: Number((grossMin / 60).toFixed(2)),
    break_deducted_minutes: breakDeducted,
    net_hours_worked: Number((netMin / 60).toFixed(2)),
    missing_out: false
  };
}

function sanitizeFilename(str) {
  return String(str || 'Site').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Site';
}

function isValidYmd(str) {
  if (!str || typeof str !== 'string') return false;
  const clean = str.trim().substring(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
  const [y, m, d] = clean.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
}

function resolveDateRange({ start_date, end_date, year, month }) {
  if (start_date && end_date) {
    const s = String(start_date).trim().substring(0, 10);
    const e = String(end_date).trim().substring(0, 10);
    if (!isValidYmd(s) || !isValidYmd(e)) {
      throw new Error('Invalid start_date or end_date. Expected YYYY-MM-DD.');
    }
    if (s > e) {
      throw new Error('start_date cannot be after end_date.');
    }
    const sDt = new Date(`${s}T00:00:00Z`);
    const eDt = new Date(`${e}T00:00:00Z`);
    const totalDays = Math.floor((eDt - sDt) / (24 * 60 * 60 * 1000)) + 1;
    if (totalDays > 366) {
      throw new Error('Date range cannot exceed 366 days.');
    }
    return {
      startDate: s,
      endDate: e,
      totalDays,
      year: sDt.getUTCFullYear(),
      month: sDt.getUTCMonth() + 1,
      isCustomRange: true,
      periodLabel: s === e ? s : `${s} to ${e}`
    };
  }

  const now = new Date();
  const currentYear = year ? parseInt(year, 10) : now.getFullYear();
  const currentMonth = month ? parseInt(month, 10) : (now.getMonth() + 1);
  const lastDayNum = new Date(currentYear, currentMonth, 0).getDate();
  const startDate = `${currentYear}-${String(currentMonth).padStart(2, '0')}-01`;
  const endDate = `${currentYear}-${String(currentMonth).padStart(2, '0')}-${String(lastDayNum).padStart(2, '0')}`;
  const mNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  return {
    startDate,
    endDate,
    totalDays: lastDayNum,
    year: currentYear,
    month: currentMonth,
    isCustomRange: false,
    periodLabel: `${mNames[currentMonth] || currentMonth} ${currentYear} (${startDate} to ${endDate})`
  };
}

function parseEmailRecipients(rawRecipients) {
  let list = [];
  if (Array.isArray(rawRecipients)) {
    list = rawRecipients;
  } else if (typeof rawRecipients === 'string') {
    list = rawRecipients.split(/[,;\n]+/);
  }
  const seen = new Set();
  const valid = [];
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const item of list) {
    const cleaned = String(item || '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (emailRegex.test(cleaned) && !seen.has(key)) {
      seen.add(key);
      valid.push(cleaned);
    }
  }
  if (valid.length === 0) {
    valid.push('acctcm06@gmail.com');
  }
  return valid;
}

async function buildAttendanceSheetData(siteId, range) {
  const { startDate, endDate, totalDays, year, month, isCustomRange, periodLabel } = range;

  const siteRes = await pool.query('SELECT * FROM sites WHERE id = $1', [Number(siteId)]);
  if (siteRes.rows.length === 0) return null;
  const site = siteRes.rows[0];

  const workersRes = await pool.query(
    'SELECT id, name, employee_code, worker_type, salary_type, base_salary, phone FROM cleaners WHERE site_id = $1 ORDER BY name ASC',
    [Number(siteId)]
  );
  const workers = workersRes.rows;

  const [attRes, phRes, advRes] = await Promise.all([
    pool.query(
      `SELECT id, worker_id, site_id, attendance_date::text AS attendance_date,
              status, in_time, out_time, ot_hours, late_hours, remarks, source, updated_at
       FROM daily_attendance
       WHERE site_id = $1 AND attendance_date >= $2 AND attendance_date <= $3
       ORDER BY attendance_date ASC, worker_id ASC`,
      [Number(siteId), startDate, endDate]
    ),
    pool.query(
      `SELECT holiday_date::text AS holiday_date, name, state
       FROM public_holidays
       WHERE holiday_date >= $1 AND holiday_date <= $2
         AND (state = 'ALL' OR state = $3)
       ORDER BY holiday_date ASC, state ASC`,
      [startDate, endDate, site.state || 'Selangor']
    ),
    pool.query(
      `SELECT a.id, a.site_id, a.worker_id, a.request_date::text AS request_date,
              a.amount::float8 AS amount, a.remarks, a.created_at,
              c.name AS worker_name, c.employee_code, c.worker_type
       FROM worker_advances a
       JOIN cleaners c ON c.id = a.worker_id
       WHERE a.site_id = $1 AND a.request_date >= $2 AND a.request_date <= $3
       ORDER BY a.request_date ASC, a.id ASC`,
      [Number(siteId), startDate, endDate]
    )
  ]);

  const phSet = new Set(phRes.rows.map(p => p.holiday_date.substring(0, 10)));
  const breakMinutes = Number(site.break_time_minutes ?? 60);
  const advByWorker = {};
  advRes.rows.forEach(a => {
    if (!advByWorker[a.worker_id]) advByWorker[a.worker_id] = [];
    advByWorker[a.worker_id].push({
      id: a.id,
      request_date: a.request_date.substring(0, 10),
      amount: Number(Number(a.amount || 0).toFixed(2)),
      remarks: a.remarks || ''
    });
  });

  // Enrich every daily attendance record with Time In/Out net hours (excl. break) & day type
  const enrichedRecords = attRes.rows.map(r => {
    const { dateStr, isSunday } = getDateDetails(r.attendance_date);
    const isPH = phSet.has(dateStr);
    const hrs = calculateDailyNetHours(r, breakMinutes);
    return {
      ...r,
      attendance_date: dateStr,
      day_type: isPH ? 'PH' : (isSunday ? 'Sunday' : 'Normal'),
      gross_hours: hrs.gross_hours,
      break_deducted_minutes: hrs.break_deducted_minutes,
      net_hours_worked: hrs.net_hours_worked,
      missing_out: hrs.missing_out
    };
  });

  const workersSummary = workers.map(w => {
    const workerRecords = enrichedRecords.filter(r => r.worker_id === w.id);
    let timesAttended = 0;
    let normalDays = 0;
    let presentCount = 0;
    let absentCount = 0;
    let halfDayCount = 0;
    let leaveCount = 0;
    let otCount = 0;
    let sundayWorkCount = 0;
    let phWorkCount = 0;
    let totalGrossHours = 0;
    let totalNetHours = 0;
    let totalOtHours = 0;
    let ot15Hours = 0;
    let ot20Hours = 0;
    let totalLateHours = 0;
    let missingOutDays = 0;

    workerRecords.forEach(r => {
      const isPH = r.day_type === 'PH';
      const isSunday = r.day_type === 'Sunday';

      if (['Present', 'OT', 'Half Day'].includes(r.status)) {
        const dayWeight = (r.status === 'Half Day' ? 0.5 : 1);
        timesAttended += dayWeight;
        if (isPH) phWorkCount += dayWeight;
        else if (isSunday) sundayWorkCount += dayWeight;
        else normalDays += dayWeight;
      }

      if (r.status === 'Present') presentCount++;
      else if (r.status === 'Absent') absentCount++;
      else if (r.status === 'Half Day') halfDayCount++;
      else if (r.status === 'Leave') leaveCount++;
      else if (r.status === 'OT') otCount++;

      totalGrossHours += Number(r.gross_hours) || 0;
      totalNetHours += Number(r.net_hours_worked) || 0;
      if (r.missing_out) missingOutDays++;

      const otVal = Number(r.ot_hours) || 0;
      totalOtHours += otVal;
      if (isPH || isSunday) ot20Hours += otVal;
      else ot15Hours += otVal;

      totalLateHours += Number(r.late_hours) || 0;
    });

    const parts = [];
    if (normalDays > 0) parts.push(`${normalDays} Normal`);
    if (sundayWorkCount > 0) parts.push(`${sundayWorkCount} Sun`);
    if (phWorkCount > 0) parts.push(`${phWorkCount} PH`);
    const daysFormula = parts.length > 0
      ? `${parts.join(' + ')} = ${timesAttended} Days`
      : '0 Days';

    const advItems = advByWorker[w.id] || [];
    const advanceTotalRm = Number(
      advItems.reduce((sum, item) => sum + (Number(item.amount) || 0), 0).toFixed(2)
    );

    return {
      worker_id: w.id,
      worker_name: w.name,
      employee_code: w.employee_code,
      worker_type: w.worker_type,
      times_attended: Number(timesAttended.toFixed(2)),
      normal_days: Number(normalDays.toFixed(2)),
      present_count: presentCount,
      absent_count: absentCount,
      half_day_count: halfDayCount,
      leave_count: leaveCount,
      ot_count: otCount,
      sunday_work_count: Number(sundayWorkCount.toFixed(2)),
      ph_work_count: Number(phWorkCount.toFixed(2)),
      total_gross_hours: Number(totalGrossHours.toFixed(2)),
      total_net_hours: Number(totalNetHours.toFixed(2)),
      missing_out_days: missingOutDays,
      ot_15_hours: Number(ot15Hours.toFixed(2)),
      ot_20_hours: Number(ot20Hours.toFixed(2)),
      total_ot_hours: Number(totalOtHours.toFixed(2)),
      total_late_hours: Number(totalLateHours.toFixed(2)),
      days_formula: daysFormula,
      advance_total_rm: advanceTotalRm,
      advance_count: advItems.length,
      advance_items: advItems
    };
  });

  const totals = workersSummary.reduce((acc, s) => {
    acc.total_attended_days += s.times_attended;
    acc.total_net_hours += s.total_net_hours;
    acc.total_absent_days += s.absent_count;
    acc.total_half_days += s.half_day_count;
    acc.total_leave_days += s.leave_count;
    acc.total_late_hours += s.total_late_hours;
    acc.total_ot_15_hours += s.ot_15_hours;
    acc.total_ot_20_hours += s.ot_20_hours;
    acc.total_ot_hours += s.total_ot_hours;
    acc.total_advance_rm += s.advance_total_rm;
    acc.total_advance_count += s.advance_count;
    return acc;
  }, {
    total_workers: workers.length,
    total_attended_days: 0,
    total_net_hours: 0,
    total_absent_days: 0,
    total_half_days: 0,
    total_leave_days: 0,
    total_late_hours: 0,
    total_ot_15_hours: 0,
    total_ot_20_hours: 0,
    total_ot_hours: 0,
    total_advance_rm: 0,
    total_advance_count: 0
  });

  totals.total_attended_days = Number(totals.total_attended_days.toFixed(2));
  totals.total_net_hours = Number(totals.total_net_hours.toFixed(2));
  totals.total_late_hours = Number(totals.total_late_hours.toFixed(2));
  totals.total_ot_15_hours = Number(totals.total_ot_15_hours.toFixed(2));
  totals.total_ot_20_hours = Number(totals.total_ot_20_hours.toFixed(2));
  totals.total_ot_hours = Number(totals.total_ot_hours.toFixed(2));
  totals.total_advance_rm = Number(totals.total_advance_rm.toFixed(2));

  return {
    site,
    year,
    month,
    start_date: startDate,
    end_date: endDate,
    total_days: totalDays,
    is_custom_range: isCustomRange,
    period_label: periodLabel,
    public_holidays: phRes.rows,
    workers,
    records: enrichedRecords,
    advances: advRes.rows.map(a => ({
      ...a,
      request_date: a.request_date.substring(0, 10),
      amount: Number(Number(a.amount || 0).toFixed(2))
    })),
    workers_summary: workersSummary,
    totals
  };
}

/**
 * Generates a 3-sheet Accounts Excel (.xlsx) workbook with:
 * - Sheet 1: Summary & Advances (Total Net Hours excl. break + Advance RM)
 * - Sheet 2: Daily Time In / Time Out & Net Hours (excl. break)
 * - Sheet 3: Advance Requests (RM)
 */
async function buildAccountsExcelBuffer(sheetData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'OPS Attendance System';
  wb.created = new Date();

  const { site, start_date: sDate, end_date: eDate, workers_summary: summaries, records, workers, advances, totals } = sheetData;
  const wMap = {};
  workers.forEach(w => { wMap[w.id] = w; });

  // ---- SHEET 1: Summary & Advances ----
  const ws1 = wb.addWorksheet('Summary_and_Advances');
  ws1.addRow([`SITE ATTENDANCE SHEET & ADVANCES — ${site.name.toUpperCase()} (${site.state || 'Selangor'})`]).font = { bold: true, size: 13 };
  ws1.addRow([`Period: ${sDate} to ${eDate} | Pattern: ${site.working_days_pattern} (${site.working_time_start} - ${site.working_time_end}) | Unpaid Break Excluded: ${site.break_time_minutes ?? 60} mins`]).font = { italic: true, size: 10 };
  ws1.addRow([]);

  const s1Headers = [
    'Site Name', 'Emp No', 'Cleaner / Worker Name', 'Category', 'Days Attended', 'Days Breakdown',
    'Total Hours Worked (Excl. Break)', 'Absent Days', 'Half Days', 'Leave Days',
    'Late (Hrs)', 'OT 1.5x (Hrs)', 'OT 2.0x (Hrs)', 'Total OT (Hrs)', 'Advance Requested (RM)'
  ];
  const headerRow1 = ws1.addRow(s1Headers);
  headerRow1.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };

  summaries.forEach((s, idx) => {
    const row = ws1.addRow([
      site.name,
      String(s.employee_code || ''),
      s.worker_name,
      s.worker_type,
      s.times_attended,
      s.days_formula,
      s.total_net_hours,
      s.absent_count,
      s.half_day_count,
      s.leave_count,
      s.total_late_hours,
      s.ot_15_hours,
      s.ot_20_hours,
      s.total_ot_hours,
      s.advance_total_rm
    ]);
    row.getCell(2).numFmt = '@';
    row.getCell(7).numFmt = '0.00';
    row.getCell(11).numFmt = '0.00';
    row.getCell(12).numFmt = '0.00';
    row.getCell(13).numFmt = '0.00';
    row.getCell(14).numFmt = '0.00';
    row.getCell(15).numFmt = '#,##0.00';
    if (idx % 2 === 1) {
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
    }
  });

  const lastDataRow1 = 4 + summaries.length;
  ws1.autoFilter = { from: 'A4', to: `O${Math.max(4, lastDataRow1)}` };
  ws1.views = [{ state: 'frozen', ySplit: 4 }];

  const totRow1 = ws1.addRow([
    site.name, 'TOTAL', `${summaries.length} Worker(s)`, '', totals.total_attended_days, '',
    totals.total_net_hours, totals.total_absent_days, totals.total_half_days, totals.total_leave_days,
    totals.total_late_hours, totals.total_ot_15_hours, totals.total_ot_20_hours, totals.total_ot_hours,
    totals.total_advance_rm
  ]);
  totRow1.font = { bold: true };
  totRow1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
  totRow1.getCell(7).numFmt = '0.00';
  totRow1.getCell(15).numFmt = '#,##0.00';

  ws1.columns = [
    { width: 22 }, { width: 13 }, { width: 24 }, { width: 16 }, { width: 14 }, { width: 26 },
    { width: 26 }, { width: 12 }, { width: 11 }, { width: 11 },
    { width: 11 }, { width: 13 }, { width: 13 }, { width: 13 }, { width: 22 }
  ];

  // ---- SHEET 2: Daily Time In / Time Out & Hours Worked (Excl. Break) ----
  const ws2 = wb.addWorksheet('Daily_Time_In_Out');
  ws2.addRow([`DAILY TIME IN / TIME OUT & HOURS WORKED (EXCL. BREAK) — ${site.name.toUpperCase()} (${sDate} to ${eDate})`]).font = { bold: true, size: 12 };
  ws2.addRow([]);

  const s2Headers = [
    'Site Name', 'Emp No', 'Cleaner / Worker Name', 'Category', 'Date', 'Day Type', 'Status',
    'Time In', 'Time Out', 'Break Excluded (Min)', 'Hours Worked (Excl. Break)',
    'Late (Hrs)', 'OT (Hrs)', 'Source', 'Remarks'
  ];
  const headerRow2 = ws2.addRow(s2Headers);
  headerRow2.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0369A1' } };

  // Sort cleanly by Cleaner Name -> Date so records are grouped per cleaner, never lumped
  const sortedRecords = [...records].sort((a, b) => {
    const wa = (wMap[a.worker_id]?.name || '').toLowerCase();
    const wbName = (wMap[b.worker_id]?.name || '').toLowerCase();
    if (wa !== wbName) return wa.localeCompare(wbName);
    return String(a.attendance_date).localeCompare(String(b.attendance_date));
  });

  sortedRecords.forEach((r, idx) => {
    const w = wMap[r.worker_id] || { name: `Worker #${r.worker_id}`, employee_code: '', worker_type: 'Cleaner' };
    const row = ws2.addRow([
      site.name,
      String(w.employee_code || ''),
      w.name,
      w.worker_type,
      r.attendance_date,
      r.day_type,
      r.status,
      r.in_time || '',
      r.out_time || (r.missing_out ? 'MISSING OUT' : ''),
      r.break_deducted_minutes,
      r.net_hours_worked,
      Number(r.late_hours) || 0,
      Number(r.ot_hours) || 0,
      r.source || 'manual',
      r.remarks || ''
    ]);
    row.getCell(2).numFmt = '@';
    row.getCell(11).numFmt = '0.00';
    row.getCell(12).numFmt = '0.00';
    row.getCell(13).numFmt = '0.00';
    if (idx % 2 === 1) {
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
    }
  });

  const lastDataRow2 = 3 + sortedRecords.length;
  ws2.autoFilter = { from: 'A3', to: `O${Math.max(3, lastDataRow2)}` };
  ws2.views = [{ state: 'frozen', ySplit: 3 }];

  const totRow2 = ws2.addRow([
    site.name, 'TOTAL', `${sortedRecords.length} Daily Record(s)`, '', '', '', '', '', '', '',
    totals.total_net_hours, totals.total_late_hours, totals.total_ot_hours, '', ''
  ]);
  totRow2.font = { bold: true };
  totRow2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
  totRow2.getCell(11).numFmt = '0.00';

  ws2.columns = [
    { width: 22 }, { width: 13 }, { width: 24 }, { width: 15 }, { width: 13 }, { width: 11 }, { width: 12 },
    { width: 10 }, { width: 13 }, { width: 20 }, { width: 24 },
    { width: 11 }, { width: 11 }, { width: 14 }, { width: 28 }
  ];

  // ---- SHEET 3: Advance Requests (RM) ----
  const ws3 = wb.addWorksheet('Advance_Requests_RM');
  ws3.addRow([`CLEANER ADVANCE REQUESTS (RM) — ${site.name.toUpperCase()} (${sDate} to ${eDate})`]).font = { bold: true, size: 12 };
  ws3.addRow([]);

  const headerRow3 = ws3.addRow(['Site Name', 'Emp No', 'Cleaner / Worker Name', 'Category', 'Request Date', 'Advance Amount (RM)', 'Remarks']);
  headerRow3.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB45309' } };

  const sortedAdvances = [...advances].sort((a, b) => {
    const na = String(a.worker_name || '').toLowerCase();
    const nb = String(b.worker_name || '').toLowerCase();
    if (na !== nb) return na.localeCompare(nb);
    return String(a.request_date).localeCompare(String(b.request_date));
  });

  sortedAdvances.forEach((a, idx) => {
    const row = ws3.addRow([
      site.name,
      String(a.employee_code || ''),
      a.worker_name,
      a.worker_type,
      a.request_date,
      a.amount,
      a.remarks || ''
    ]);
    row.getCell(2).numFmt = '@';
    row.getCell(6).numFmt = '#,##0.00';
    if (idx % 2 === 1) {
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
    }
  });

  const lastDataRow3 = 3 + sortedAdvances.length;
  ws3.autoFilter = { from: 'A3', to: `G${Math.max(3, lastDataRow3)}` };
  ws3.views = [{ state: 'frozen', ySplit: 3 }];

  const totRow3 = ws3.addRow([site.name, 'TOTAL', `${sortedAdvances.length} Request(s)`, '', '', totals.total_advance_rm, '']);
  totRow3.font = { bold: true };
  totRow3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
  totRow3.getCell(6).numFmt = '#,##0.00';

  ws3.columns = [
    { width: 22 }, { width: 13 }, { width: 24 }, { width: 16 }, { width: 14 }, { width: 22 }, { width: 32 }
  ];

  return wb.xlsx.writeBuffer();
}

/**
 * Generates a parser-ready Million Payroll Software (Malaysia) import workbook (.xlsx):
 * - Sheet 1 (Million_Payroll_Import): STRICT Row 1 headers + Row 2+ employee rows ONLY
 *   (no banners, no merged cells, no footer totals) with EmpNo forced to Text (@).
 * - Sheet 2 (Daily_Hours_Reference): Day-by-day Time In / Time Out / Net Hours (excl. break)
 * - Sheet 3 (Million_Import_Guide): Exact Column #1-#14 mapping for Million Payroll File Format Settings
 */
async function buildMillionPayrollExcelBuffer(sheetData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'OPS Attendance System — Million Payroll Export';
  wb.created = new Date();

  const { site, start_date: sDate, end_date: eDate, workers_summary: summaries, records, workers } = sheetData;
  const wMap = {};
  workers.forEach(w => { wMap[w.id] = w; });

  // ---- SHEET 1: Million_Payroll_Import (CLEAN FOR DIRECT SOFTWARE IMPORT) ----
  const ws1 = wb.addWorksheet('Million_Payroll_Import');
  const headers = [
    'EmpNo',
    'EmployeeName',
    'NormalWorkDays',
    'TotalWorkDays',
    'TotalWorkHours',
    'OT_1_5_Hours',
    'OT_2_0_Hours',
    'RestDay_Days',
    'PublicHoliday_Days',
    'Absent_UnpaidLeave_Days',
    'HalfDay_Days',
    'Leave_Days',
    'Late_Hours',
    'Advance_RM'
  ];
  const hRow = ws1.addRow(headers);
  hRow.font = { bold: true };

  summaries.forEach(s => {
    const row = ws1.addRow([
      String(s.employee_code || ''),
      s.worker_name,
      Number(s.normal_days || 0),
      Number(s.times_attended || 0),
      Number(s.total_net_hours || 0),
      Number(s.ot_15_hours || 0),
      Number(s.ot_20_hours || 0),
      Number(s.sunday_work_count || 0),
      Number(s.ph_work_count || 0),
      Number(s.absent_count || 0),
      Number(s.half_day_count || 0),
      Number(s.leave_count || 0),
      Number(s.total_late_hours || 0),
      Number(s.advance_total_rm || 0)
    ]);
    // Keep EmpNo strictly as Text so Million Payroll matches leading zeros (e.g. "001" or "CL01")
    row.getCell(1).numFmt = '@';
    for (let c = 3; c <= 14; c++) {
      row.getCell(c).numFmt = '0.00';
    }
  });

  ws1.columns = [
    { width: 15 }, { width: 24 }, { width: 16 }, { width: 15 }, { width: 16 },
    { width: 15 }, { width: 15 }, { width: 14 }, { width: 19 }, { width: 24 },
    { width: 14 }, { width: 13 }, { width: 13 }, { width: 14 }
  ];

  // ---- SHEET 2: Daily_Hours_Reference (Audit log of Time In, Time Out & Hours Excl. Break) ----
  const ws2 = wb.addWorksheet('Daily_Hours_Reference');
  ws2.addRow(['Date', 'EmpNo', 'EmployeeName', 'Status', 'TimeIn', 'TimeOut', 'BreakExcludedMin', 'NetHoursWorked', 'LateHours', 'OTHours', 'DayType', 'Remarks']).font = { bold: true };
  records.forEach(r => {
    const w = wMap[r.worker_id] || { name: `Worker #${r.worker_id}`, employee_code: '' };
    const row = ws2.addRow([
      r.attendance_date,
      String(w.employee_code || ''),
      w.name,
      r.status,
      r.in_time || '',
      r.out_time || '',
      r.break_deducted_minutes,
      r.net_hours_worked,
      Number(r.late_hours) || 0,
      Number(r.ot_hours) || 0,
      r.day_type,
      r.remarks || ''
    ]);
    row.getCell(2).numFmt = '@';
    row.getCell(8).numFmt = '0.00';
  });
  ws2.columns = [
    { width: 13 }, { width: 14 }, { width: 22 }, { width: 12 }, { width: 10 }, { width: 10 },
    { width: 17 }, { width: 16 }, { width: 11 }, { width: 11 }, { width: 11 }, { width: 26 }
  ];

  // ---- SHEET 3: Million_Import_Guide (One-Time Mapping Setup) ----
  const ws3 = wb.addWorksheet('Million_Import_Guide');
  ws3.addRow([`MILLION PAYROLL IMPORT MAPPING GUIDE — ${site.name} (${sDate} to ${eDate})`]).font = { bold: true, size: 12 };
  ws3.addRow(['Set up this column mapping ONCE in Million Payroll -> System -> Administrative Tools -> File Format Settings (or Transaction -> Payroll -> Import External File).']);
  ws3.addRow(['Important: Ensure EmpNo in Column 1 matches Employee No. in Million Payroll -> Employee Maintenance.']);
  ws3.addRow([]);
  ws3.addRow(['Excel Col #', 'Column Letter', 'Header Name', 'Map to Million Payroll Field', 'Notes']).font = { bold: true };
  const mappingRows = [
    [1, 'A', 'EmpNo', 'Employee No (Mandatory)', 'Stored as Text to preserve leading zeros'],
    [2, 'B', 'EmployeeName', '0 (Ignore / Reference Only)', 'Visual verification only'],
    [3, 'C', 'NormalWorkDays', 'Normal Work Days / Pay Days', 'Mon-Sat attended days'],
    [4, 'D', 'TotalWorkDays', 'Total Work Days (Optional)', 'All attended days incl. Sun & PH'],
    [5, 'E', 'TotalWorkHours', 'Work Hours / Normal Hours', 'Net Hours Worked EXCLUDING unpaid break'],
    [6, 'F', 'OT_1_5_Hours', 'Overtime 1.5x (OT 1.5)', 'Mon-Sat overtime hours'],
    [7, 'G', 'OT_2_0_Hours', 'Overtime 2.0x (OT 2.0)', 'Sunday & Public Holiday overtime hours'],
    [8, 'H', 'RestDay_Days', 'Rest Day Work', 'Sunday days worked'],
    [9, 'I', 'PublicHoliday_Days', 'Public Holiday Work', 'Malaysian Public Holiday days worked'],
    [10, 'J', 'Absent_UnpaidLeave_Days', 'Unpaid Leave / Absent', 'Absent days'],
    [11, 'K', 'HalfDay_Days', 'Half Day (or 0 if unused)', 'Half-day occurrences'],
    [12, 'L', 'Leave_Days', 'Annual / Medical Leave', 'Recorded leave days'],
    [13, 'M', 'Late_Hours', 'Lateness (Hours)', 'Total late hours'],
    [14, 'N', 'Advance_RM', 'Advance / Deduction (RM)', 'Cleaner advance requested in RM']
  ];
  mappingRows.forEach(r => ws3.addRow(r));
  ws3.columns = [{ width: 12 }, { width: 14 }, { width: 25 }, { width: 32 }, { width: 42 }];

  return wb.xlsx.writeBuffer();
}

function normalizeWhatsAppNumber(raw) {
  if (raw === null || raw === undefined) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) return '60' + digits.slice(1);
  if (digits.startsWith('60')) return digits;
  if (digits.startsWith('6')) return digits;
  return digits;
}

function timeToMinutes(tStr) {
  if (!tStr || !tStr.includes(':')) return 0;
  const [h, m] = tStr.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

// ==========================================
// MODULE 1: SITE MANAGEMENT
// ==========================================

// List Sites
router.get('/api/operations/sites', async function (_req, res) {
  try {
    const query = `
      SELECT s.id, s.name, s.state, COALESCE(s.site_type, 'external') AS site_type,
             s.client_id, s.latitude, s.longitude, s.radius_meters,
             s.pic_name, s.pic_phone, s.pic_email, s.opening_date,
             s.working_days_pattern, s.working_time_start, s.working_time_end,
             s.break_time_minutes, s.allowed_worker_types, s.landscaper_salary_type,
             s.created_at,
             (SELECT COUNT(*)::int FROM cleaners c WHERE c.site_id = s.id) AS worker_count
      FROM sites s
      ORDER BY s.name ASC
    `;
    const { rows } = await pool.query(query);
    return res.json(rows);
  } catch (error) {
    console.error('Error in GET /api/operations/sites', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// Create Site
router.post('/api/operations/sites', async function (req, res) {
  try {
    const {
      name,
      state = 'Selangor',
      site_type = 'external',
      pic_name,
      pic_phone,
      pic_email,
      opening_date,
      longitude,
      latitude,
      radius_meters = 150,
      working_days_pattern = 'Mon-Fri',
      working_time_start = '09:00',
      working_time_end = '17:00',
      break_time_minutes = 60,
      allowed_worker_types = ['Cleaner', 'General Worker', 'Landscaper'],
      landscaper_salary_type = 'monthly'
    } = req.body || {};

    const normalizedSiteType = String(site_type || 'external').toLowerCase() === 'internal' ? 'internal' : 'external';
    const isInternal = normalizedSiteType === 'internal';
    const hasLat = latitude !== undefined && latitude !== null && String(latitude).trim() !== '';
    const hasLon = longitude !== undefined && longitude !== null && String(longitude).trim() !== '';

    if (!name || !pic_name || !pic_phone || !pic_email || !opening_date || (!isInternal && (!hasLat || !hasLon))) {
      return res.status(400).json({
        error: isInternal
          ? 'Required fields missing: Site Name, PIC Name, PIC Phone, PIC Email, Opening Date.'
          : 'Required fields missing: Site Name, PIC Name, PIC Phone, PIC Email, Opening Date, Latitude, Longitude.'
      });
    }

    const cleanPhone = normalizeWhatsAppNumber(pic_phone);
    const workerTypesArray = Array.isArray(allowed_worker_types) && allowed_worker_types.length > 0
      ? allowed_worker_types
      : ['Cleaner'];

    const clientRes = await pool.query('SELECT id FROM clients LIMIT 1');
    const clientId = clientRes.rows[0]?.id || 1;

    const latVal = isInternal ? (hasLat ? Number(latitude) : null) : Number(latitude);
    const lonVal = isInternal ? (hasLon ? Number(longitude) : null) : Number(longitude);

    const insertSql = `
      INSERT INTO sites (
        client_id, name, state, site_type, latitude, longitude, radius_meters,
        pic_name, pic_phone, pic_email, opening_date,
        working_days_pattern, working_time_start, working_time_end,
        break_time_minutes, allowed_worker_types, landscaper_salary_type
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      RETURNING *
    `;

    const { rows } = await pool.query(insertSql, [
      clientId,
      name.trim(),
      (state && String(state).trim()) ? String(state).trim() : 'Selangor',
      normalizedSiteType,
      latVal,
      lonVal,
      Number(radius_meters) || 150,
      pic_name.trim(),
      cleanPhone,
      pic_email.trim(),
      opening_date,
      (working_days_pattern && String(working_days_pattern).trim()) ? String(working_days_pattern).trim() : 'Mon-Fri',
      working_time_start.trim() || '09:00',
      working_time_end.trim() || '17:00',
      Number(break_time_minutes) || 60,
      JSON.stringify(workerTypesArray),
      ['monthly', 'daily'].includes(landscaper_salary_type) ? landscaper_salary_type : 'monthly'
    ]);

    const newSite = rows[0];

    // Ensure PIC table is in sync so PIC WhatsApp routing works
    await pool.query(
      `INSERT INTO pics (site_id, name, whatsapp_number)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [newSite.id, pic_name.trim(), cleanPhone]
    );

    return res.status(201).json(newSite);
  } catch (error) {
    console.error('Error in POST /api/operations/sites', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// Update Site
router.put('/api/operations/sites/:id', async function (req, res) {
  try {
    const { id } = req.params;
    const {
      name,
      state,
      site_type,
      pic_name,
      pic_phone,
      pic_email,
      opening_date,
      longitude,
      latitude,
      radius_meters,
      working_days_pattern,
      working_time_start,
      working_time_end,
      break_time_minutes,
      allowed_worker_types,
      landscaper_salary_type
    } = req.body || {};

    const cleanPhone = pic_phone ? normalizeWhatsAppNumber(pic_phone) : null;
    const normalizedSiteType = site_type !== undefined
      ? (String(site_type).toLowerCase() === 'internal' ? 'internal' : 'external')
      : null;

    const hasLat = latitude !== undefined && latitude !== null && String(latitude).trim() !== '';
    const hasLon = longitude !== undefined && longitude !== null && String(longitude).trim() !== '';
    const clearCoords = normalizedSiteType === 'internal' && !hasLat && !hasLon;

    const updateSql = `
      UPDATE sites
      SET name = COALESCE($1, name),
          state = COALESCE($2, state),
          site_type = COALESCE($3, site_type),
          pic_name = COALESCE($4, pic_name),
          pic_phone = COALESCE($5, pic_phone),
          pic_email = COALESCE($6, pic_email),
          opening_date = COALESCE($7, opening_date),
          latitude = CASE WHEN $17::boolean THEN NULL ELSE COALESCE($8, latitude) END,
          longitude = CASE WHEN $17::boolean THEN NULL ELSE COALESCE($9, longitude) END,
          radius_meters = COALESCE($10, radius_meters),
          working_days_pattern = COALESCE($11, working_days_pattern),
          working_time_start = COALESCE($12, working_time_start),
          working_time_end = COALESCE($13, working_time_end),
          break_time_minutes = COALESCE($14, break_time_minutes),
          allowed_worker_types = COALESCE($15, allowed_worker_types),
          landscaper_salary_type = COALESCE($16, landscaper_salary_type)
      WHERE id = $18
      RETURNING *
    `;

    const { rows } = await pool.query(updateSql, [
      name ? name.trim() : null,
      state ? String(state).trim() : null,
      normalizedSiteType,
      pic_name ? pic_name.trim() : null,
      cleanPhone,
      pic_email ? pic_email.trim() : null,
      opening_date || null,
      hasLat ? Number(latitude) : null,
      hasLon ? Number(longitude) : null,
      radius_meters !== undefined ? Number(radius_meters) : null,
      working_days_pattern || null,
      working_time_start || null,
      working_time_end || null,
      break_time_minutes !== undefined ? Number(break_time_minutes) : null,
      allowed_worker_types ? JSON.stringify(allowed_worker_types) : null,
      landscaper_salary_type || null,
      clearCoords,
      Number(id)
    ]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Site not found' });
    }

    // Sync PIC record
    if (pic_name || cleanPhone) {
      const picUpdate = await pool.query(
        `UPDATE pics SET name = COALESCE($1, name), whatsapp_number = COALESCE($2, whatsapp_number) WHERE site_id = $3`,
        [pic_name ? pic_name.trim() : null, cleanPhone, Number(id)]
      );
      if (picUpdate.rowCount === 0 && cleanPhone) {
        await pool.query(
          `INSERT INTO pics (site_id, name, whatsapp_number) VALUES ($1, $2, $3)`,
          [Number(id), (pic_name || rows[0].pic_name || 'OPS PIC').trim(), cleanPhone]
        );
      }
    }

    return res.json(rows[0]);
  } catch (error) {
    console.error('Error in PUT /api/operations/sites/:id', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// Delete Site
router.delete('/api/operations/sites/:id', async function (req, res) {
  try {
    const { id } = req.params;
    const { rowCount } = await pool.query('DELETE FROM sites WHERE id = $1', [Number(id)]);
    if (rowCount === 0) return res.status(404).json({ error: 'Site not found' });
    return res.json({ ok: true });
  } catch (error) {
    console.error('Error in DELETE /api/operations/sites/:id', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// ==========================================
// MODULE 2: WORKER TYPES & SALARY TYPES
// ==========================================

// List Workers
router.get('/api/operations/workers', async function (req, res) {
  try {
    const { site_id, worker_type, search } = req.query;
    let query = `
      SELECT c.id, c.site_id, c.name, c.employee_code, c.phone, c.status,
             c.worker_type, c.salary_type, c.base_salary, c.created_at,
             s.name AS site_name, COALESCE(s.site_type, 'external') AS site_type,
             s.working_days_pattern, s.working_time_start, s.working_time_end
      FROM cleaners c
      JOIN sites s ON s.id = c.site_id
      WHERE 1=1
    `;
    const params = [];
    if (site_id) {
      params.push(site_id);
      query += ` AND c.site_id = $${params.length}`;
    }
    if (worker_type) {
      params.push(worker_type);
      query += ` AND c.worker_type = $${params.length}`;
    }
    if (search) {
      params.push(`%${search.trim()}%`);
      query += ` AND (c.name ILIKE $${params.length} OR c.employee_code ILIKE $${params.length})`;
    }
    query += ' ORDER BY c.name ASC';

    const { rows } = await pool.query(query, params);
    return res.json(rows);
  } catch (error) {
    console.error('Error in GET /api/operations/workers', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Add Worker
router.post('/api/operations/workers', async function (req, res) {
  try {
    const { site_id, name, employee_code, worker_type = 'Cleaner', salary_type, base_salary, phone } = req.body || {};

    if (!site_id || !name || !employee_code) {
      return res.status(400).json({ error: 'Site, Worker Name, and Employee Code are required.' });
    }

    const type = ['Cleaner', 'General Worker', 'Landscaper', 'Internal Cleaner', 'Driver'].includes(worker_type)
      ? worker_type
      : 'Cleaner';

    // Worker salary basis: OPS can configure Monthly or Daily for any worker
    let enforcedSalaryType = 'monthly';
    if (salary_type) {
      enforcedSalaryType = String(salary_type).toLowerCase() === 'daily' ? 'daily' : 'monthly';
    } else if (type === 'General Worker') {
      enforcedSalaryType = 'daily';
    } else {
      enforcedSalaryType = 'monthly';
    }

    const baseVal = Number(base_salary) > 0 ? Number(base_salary) : (enforcedSalaryType === 'monthly' ? 1500.00 : 80.00);

    const insertSql = `
      INSERT INTO cleaners (site_id, name, employee_code, worker_type, salary_type, base_salary, phone)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `;

    const { rows } = await pool.query(insertSql, [
      Number(site_id),
      name.trim(),
      employee_code.trim().toUpperCase(),
      type,
      enforcedSalaryType,
      baseVal,
      phone ? phone.trim() : null
    ]);

    return res.status(201).json(rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Employee code already exists. Please choose a unique code.' });
    }
    console.error('Error in POST /api/operations/workers', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// Update Worker
router.put('/api/operations/workers/:id', async function (req, res) {
  try {
    const { id } = req.params;
    const { site_id, name, employee_code, worker_type, salary_type, base_salary, phone, status } = req.body || {};

    let enforcedSalaryType = undefined;
    if (salary_type) {
      enforcedSalaryType = String(salary_type).toLowerCase() === 'daily' ? 'daily' : 'monthly';
    } else if (worker_type === 'General Worker') {
      enforcedSalaryType = 'daily';
    } else if (worker_type === 'Cleaner') {
      enforcedSalaryType = 'monthly';
    }

    const updateSql = `
      UPDATE cleaners
      SET site_id = COALESCE($1, site_id),
          name = COALESCE($2, name),
          employee_code = COALESCE($3, employee_code),
          worker_type = COALESCE($4, worker_type),
          salary_type = COALESCE($5, salary_type),
          base_salary = COALESCE($6, base_salary),
          phone = COALESCE($7, phone),
          status = COALESCE($8, status)
      WHERE id = $9
      RETURNING *
    `;

    const { rows } = await pool.query(updateSql, [
      site_id ? Number(site_id) : null,
      name ? name.trim() : null,
      employee_code ? employee_code.trim().toUpperCase() : null,
      worker_type || null,
      enforcedSalaryType || salary_type || null,
      base_salary !== undefined ? Number(base_salary) : null,
      phone !== undefined ? phone : null,
      status || null,
      Number(id)
    ]);

    if (rows.length === 0) return res.status(404).json({ error: 'Worker not found' });
    return res.json(rows[0]);
  } catch (error) {
    console.error('Error in PUT /api/operations/workers/:id', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// Delete Worker
router.delete('/api/operations/workers/:id', async function (req, res) {
  try {
    const { id } = req.params;
    const { rowCount } = await pool.query('DELETE FROM cleaners WHERE id = $1', [Number(id)]);
    if (rowCount === 0) return res.status(404).json({ error: 'Worker not found' });
    return res.json({ ok: true });
  } catch (error) {
    console.error('Error in DELETE /api/operations/workers/:id', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// ==========================================
// MODULE 3: ATTENDANCE SYSTEM & DAILY SHEET
// ==========================================

// Get Attendance Sheet for Site & Selected Date Range (or Year/Month) — includes Cleaner Advance Requests (RM)
router.get('/api/operations/attendance-sheet', async function (req, res) {
  try {
    const { site_id, start_date, end_date, year, month } = req.query;
    if (!site_id) return res.status(400).json({ error: 'site_id is required' });

    let range;
    try {
      range = resolveDateRange({ start_date, end_date, year, month });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const sheetData = await buildAttendanceSheetData(site_id, range);
    if (!sheetData) return res.status(404).json({ error: 'Site not found' });

    return res.json(sheetData);
  } catch (error) {
    console.error('Error in /api/operations/attendance-sheet', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// Auto-generate standard schedule for all workers at a site across a selected date range (or Year/Month)
async function handleGenerateAttendanceSheet(req, res) {
  try {
    const { site_id, start_date, end_date, year, month } = req.body || {};
    if (!site_id) return res.status(400).json({ error: 'site_id is required' });

    let range;
    try {
      range = resolveDateRange({ start_date, end_date, year, month });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const siteRes = await pool.query('SELECT * FROM sites WHERE id = $1', [Number(site_id)]);
    if (siteRes.rows.length === 0) return res.status(404).json({ error: 'Site not found' });
    const site = siteRes.rows[0];

    const workersRes = await pool.query('SELECT id, name FROM cleaners WHERE site_id = $1', [Number(site_id)]);
    const workers = workersRes.rows;
    if (workers.length === 0) return res.status(400).json({ error: 'No workers assigned to this site yet.' });

    const { startDate, endDate, periodLabel } = range;

    const phRes = await pool.query(
      `SELECT holiday_date::text AS holiday_date
       FROM public_holidays
       WHERE holiday_date >= $1 AND holiday_date <= $2
         AND (state = 'ALL' OR state = $3)`,
      [startDate, endDate, site.state || 'Selangor']
    );
    const phSet = new Set(phRes.rows.map(p => p.holiday_date.substring(0, 10)));

    const pattern = site.working_days_pattern || 'Mon-Fri';
    const activeDaysSet = parseWorkingDaysPattern(pattern);
    let insertedCount = 0;

    // Iterate day by day from startDate to endDate safely in UTC
    const cursor = new Date(`${startDate}T00:00:00Z`);
    const endDt = new Date(`${endDate}T00:00:00Z`);

    while (cursor <= endDt) {
      const y = cursor.getUTCFullYear();
      const m = String(cursor.getUTCMonth() + 1).padStart(2, '0');
      const d = String(cursor.getUTCDate()).padStart(2, '0');
      const dateStr = `${y}-${m}-${d}`;
      const dow = cursor.getUTCDay(); // 0 = Sun, 6 = Sat
      const isPH = phSet.has(dateStr);

      if (activeDaysSet.has(dow) && !isPH) {
        for (const w of workers) {
          const insertRes = await pool.query(
            `INSERT INTO daily_attendance (
               site_id, worker_id, attendance_date, status, in_time, out_time, remarks, source
             )
             VALUES ($1, $2, $3, 'Present', $4, $5, 'Standard Scheduled Shift', 'ops_schedule')
             ON CONFLICT (site_id, worker_id, attendance_date) DO NOTHING`,
            [Number(site_id), w.id, dateStr, site.working_time_start || '09:00', site.working_time_end || '17:00']
          );
          if (insertRes.rowCount > 0) insertedCount++;
        }
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    return res.json({
      success: true,
      start_date: startDate,
      end_date: endDate,
      period_label: periodLabel,
      message: `Created attendance sheet for ${site.name} (${periodLabel}) — ${workers.length} worker(s), ${insertedCount} scheduled shift(s) added without overwriting existing records.`,
      inserted_count: insertedCount
    });
  } catch (error) {
    console.error('Error in generate attendance sheet', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
}

router.post('/api/operations/attendance/generate-month', handleGenerateAttendanceSheet);
router.post('/api/operations/attendance/generate', handleGenerateAttendanceSheet);

// ==========================================
// CLEANER ADVANCE REQUESTS (RM) CRUD
// ==========================================
router.get('/api/operations/advances', async function (req, res) {
  try {
    const { site_id, worker_id, start_date, end_date, year, month } = req.query;
    const params = [];
    let query = `
      SELECT a.id, a.site_id, a.worker_id, a.request_date::text AS request_date,
             a.amount::float8 AS amount, a.remarks, a.created_at,
             c.name AS worker_name, c.employee_code, c.worker_type,
             s.name AS site_name
      FROM worker_advances a
      JOIN cleaners c ON c.id = a.worker_id
      JOIN sites s ON s.id = a.site_id
      WHERE 1=1
    `;

    if (site_id) {
      params.push(Number(site_id));
      query += ` AND a.site_id = $${params.length}`;
    }
    if (worker_id) {
      params.push(Number(worker_id));
      query += ` AND a.worker_id = $${params.length}`;
    }
    if ((start_date && end_date) || (year && month)) {
      let range;
      try {
        range = resolveDateRange({ start_date, end_date, year, month });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      params.push(range.startDate, range.endDate);
      query += ` AND a.request_date >= $${params.length - 1} AND a.request_date <= $${params.length}`;
    }

    query += ' ORDER BY a.request_date DESC, a.id DESC';
    const result = await pool.query(query, params);
    const advances = result.rows.map(r => ({
      ...r,
      request_date: r.request_date.substring(0, 10),
      amount: Number(Number(r.amount || 0).toFixed(2))
    }));
    const totalRm = Number(advances.reduce((s, r) => s + r.amount, 0).toFixed(2));
    return res.json({ advances, total_advance_rm: totalRm });
  } catch (error) {
    console.error('Error in GET /api/operations/advances', error);
    return res.status(500).json({ error: error.message });
  }
});

router.post('/api/operations/advances', async function (req, res) {
  try {
    const { site_id, worker_id, request_date, amount, remarks } = req.body || {};
    if (!site_id || !worker_id || amount === undefined || amount === null || amount === '') {
      return res.status(400).json({ error: 'site_id, worker_id, and amount (RM) are required' });
    }
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'Advance amount must be greater than RM 0.00' });
    }
    const cleanDate = request_date ? String(request_date).trim().substring(0, 10) : new Date().toISOString().substring(0, 10);
    if (!isValidYmd(cleanDate)) {
      return res.status(400).json({ error: 'Invalid request_date. Expected YYYY-MM-DD.' });
    }

    const workerRes = await pool.query(
      'SELECT id, name, site_id FROM cleaners WHERE id = $1',
      [Number(worker_id)]
    );
    if (workerRes.rows.length === 0) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    const insertRes = await pool.query(
      `INSERT INTO worker_advances (site_id, worker_id, request_date, amount, remarks)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, site_id, worker_id, request_date::text AS request_date, amount::float8 AS amount, remarks, created_at`,
      [Number(site_id), Number(worker_id), cleanDate, numericAmount.toFixed(2), (remarks || '').trim()]
    );

    return res.status(201).json({
      success: true,
      message: `Advance request of RM ${numericAmount.toFixed(2)} recorded for ${workerRes.rows[0].name} (${cleanDate}).`,
      advance: insertRes.rows[0]
    });
  } catch (error) {
    console.error('Error in POST /api/operations/advances', error);
    return res.status(500).json({ error: error.message });
  }
});

router.delete('/api/operations/advances/:id', async function (req, res) {
  try {
    const { id } = req.params;
    const delRes = await pool.query(
      'DELETE FROM worker_advances WHERE id = $1 RETURNING id, amount::float8 AS amount',
      [Number(id)]
    );
    if (delRes.rowCount === 0) {
      return res.status(404).json({ error: 'Advance request not found' });
    }
    return res.json({
      success: true,
      message: `Removed advance request (RM ${Number(delRes.rows[0].amount || 0).toFixed(2)}).`
    });
  } catch (error) {
    console.error('Error in DELETE /api/operations/advances/:id', error);
    return res.status(500).json({ error: error.message });
  }
});

// ==========================================
// PUBLIC HOLIDAYS MANAGEMENT (STATE-AWARE CRUD)
// ==========================================
router.get('/api/operations/public-holidays', async function (req, res) {
  try {
    const { year, state, include_national } = req.query;
    let query = 'SELECT id, holiday_date::text AS holiday_date, name, state FROM public_holidays WHERE 1=1';
    const params = [];

    if (year) {
      params.push(`${year}-01-01`, `${year}-12-31`);
      query += ` AND holiday_date >= $${params.length - 1} AND holiday_date <= $${params.length}`;
    }
    if (state && state !== 'EVERY') {
      if (state === 'ALL') {
        query += ` AND state = 'ALL'`;
      } else if (include_national === 'true') {
        params.push(String(state).trim());
        query += ` AND (state = 'ALL' OR state = $${params.length})`;
      } else {
        params.push(String(state).trim());
        query += ` AND state = $${params.length}`;
      }
    }

    query += ' ORDER BY holiday_date ASC, state ASC';
    const result = await pool.query(query, params);
    return res.json({ public_holidays: result.rows });
  } catch (error) {
    console.error('Error in GET /api/operations/public-holidays', error);
    return res.status(500).json({ error: error.message });
  }
});

router.post('/api/operations/public-holidays', async function (req, res) {
  try {
    const { holiday_date, name, state } = req.body || {};
    if (!holiday_date || !name) {
      return res.status(400).json({ error: 'holiday_date (YYYY-MM-DD) and name are required' });
    }
    const cleanDate = String(holiday_date).trim().substring(0, 10);
    const cleanName = String(name).trim();
    const cleanState = (state && String(state).trim()) ? String(state).trim() : 'ALL';

    const insertRes = await pool.query(
      `INSERT INTO public_holidays (holiday_date, name, state)
       VALUES ($1, $2, $3)
       ON CONFLICT (holiday_date, state) DO UPDATE SET name = EXCLUDED.name
       RETURNING id, holiday_date::text AS holiday_date, name, state`,
      [cleanDate, cleanName, cleanState]
    );

    const scopeLabel = cleanState === 'ALL' ? 'All States (National)' : cleanState;
    return res.json({
      success: true,
      message: `Public holiday "${cleanName}" (${cleanDate} — ${scopeLabel}) saved successfully.`,
      holiday: insertRes.rows[0]
    });
  } catch (error) {
    console.error('Error in POST /api/operations/public-holidays', error);
    return res.status(500).json({ error: error.message });
  }
});

router.delete('/api/operations/public-holidays/:id', async function (req, res) {
  try {
    const { id } = req.params;
    const deleteRes = await pool.query(
      'DELETE FROM public_holidays WHERE id = $1 RETURNING id, holiday_date::text AS holiday_date, name, state',
      [Number(id)]
    );
    if (deleteRes.rowCount === 0) {
      return res.status(404).json({ error: 'Public holiday not found' });
    }
    return res.json({
      success: true,
      message: `Public holiday "${deleteRes.rows[0].name}" (${deleteRes.rows[0].state}) removed.`,
      holiday: deleteRes.rows[0]
    });
  } catch (error) {
    console.error('Error in DELETE /api/operations/public-holidays', error);
    return res.status(500).json({ error: error.message });
  }
});

// Update Worker Attendance Daily
router.post('/api/operations/attendance', async function (req, res) {
  try {
    const { site_id, worker_id, date, status, in_time, out_time, ot_hours, late_hours, remarks } = req.body || {};

    if (!site_id || !worker_id || !date || !status) {
      return res.status(400).json({ error: 'site_id, worker_id, date, and status are required' });
    }

    const validStatuses = ['Present', 'Absent', 'Half Day', 'Leave', 'OT'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Choose from: ${validStatuses.join(', ')}` });
    }

    // Site lookup for working times
    const siteRes = await pool.query('SELECT working_time_start, working_time_end FROM sites WHERE id = $1', [Number(site_id)]);
    const site = siteRes.rows[0] || {};

    let computedLate = Number(late_hours) || 0;
    let computedOt = Number(ot_hours) || 0;

    // Auto-calculate late hours if in_time provided and late_hours not given
    if (in_time && in_time.includes(':') && late_hours === undefined) {
      const siteStartMin = timeToMinutes(site.working_time_start || '09:00');
      const inMin = timeToMinutes(in_time);
      if (inMin > siteStartMin) {
        computedLate = Number(((inMin - siteStartMin) / 60).toFixed(2));
      }
    }

    // Auto-calculate OT hours if out_time provided and ot_hours not given
    if (out_time && out_time.includes(':') && ot_hours === undefined) {
      const siteEndMin = timeToMinutes(site.working_time_end || '17:00');
      const outMin = timeToMinutes(out_time);
      if (outMin > siteEndMin) {
        computedOt = Number(((outMin - siteEndMin) / 60).toFixed(2));
      }
    }

    const upsertSql = `
      INSERT INTO daily_attendance (
        site_id, worker_id, attendance_date, status,
        in_time, out_time, ot_hours, late_hours, remarks, source, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'manual', now())
      ON CONFLICT (site_id, worker_id, attendance_date) DO UPDATE
      SET status = EXCLUDED.status,
          in_time = COALESCE(EXCLUDED.in_time, daily_attendance.in_time),
          out_time = COALESCE(EXCLUDED.out_time, daily_attendance.out_time),
          ot_hours = EXCLUDED.ot_hours,
          late_hours = EXCLUDED.late_hours,
          remarks = EXCLUDED.remarks,
          source = 'manual',
          updated_at = now()
      RETURNING *
    `;

    const { rows } = await pool.query(upsertSql, [
      Number(site_id),
      Number(worker_id),
      date,
      status,
      in_time || null,
      out_time || null,
      computedOt,
      computedLate,
      remarks ? remarks.trim() : null
    ]);

    return res.json(rows[0]);
  } catch (error) {
    console.error('Error in POST /api/operations/attendance', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// ==========================================
// MODULE 4: SALARY CALCULATION & PAYROLL
// ==========================================

// ==========================================
// EXCEL EXPORTS: ACCOUNTS SHEET & MILLION PAYROLL IMPORT FORMAT
// ==========================================
router.get('/api/operations/attendance/export-accounts-excel', async function (req, res) {
  try {
    const { site_id, start_date, end_date, year, month } = req.query;
    if (!site_id) return res.status(400).json({ error: 'site_id is required' });

    let range;
    try {
      range = resolveDateRange({ start_date, end_date, year, month });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const sheetData = await buildAttendanceSheetData(site_id, range);
    if (!sheetData) return res.status(404).json({ error: 'Site not found' });

    const buffer = await buildAccountsExcelBuffer(sheetData);
    const filename = `Accounts_Attendance_${sanitizeFilename(sheetData.site.name)}_${sheetData.start_date}_to_${sheetData.end_date}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('Error in export-accounts-excel', error);
    return res.status(500).json({ error: 'Failed to generate Accounts Excel: ' + error.message });
  }
});

router.get('/api/operations/attendance/export-million-excel', async function (req, res) {
  try {
    const { site_id, start_date, end_date, year, month } = req.query;
    if (!site_id) return res.status(400).json({ error: 'site_id is required' });

    let range;
    try {
      range = resolveDateRange({ start_date, end_date, year, month });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const sheetData = await buildAttendanceSheetData(site_id, range);
    if (!sheetData) return res.status(404).json({ error: 'Site not found' });

    const buffer = await buildMillionPayrollExcelBuffer(sheetData);
    const filename = `Million_Payroll_Import_${sanitizeFilename(sheetData.site.name)}_${sheetData.start_date}_to_${sheetData.end_date}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('Error in export-million-excel', error);
    return res.status(500).json({ error: 'Failed to generate Million Payroll Excel: ' + error.message });
  }
});

// ==========================================
// ATTENDANCE SHEET DISPATCH TO ACCOUNTS & ADDITIONAL RECIPIENTS
// ==========================================
router.post('/api/operations/attendance/send-email', async function (req, res) {
  try {
    const { site_id, start_date, end_date, year, month, recipients, recipient_email, notes } = req.body || {};

    if (!site_id) {
      return res.status(400).json({ error: 'site_id is required' });
    }

    let range;
    try {
      range = resolveDateRange({ start_date, end_date, year, month });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const sheetData = await buildAttendanceSheetData(site_id, range);
    if (!sheetData) return res.status(404).json({ error: 'Site not found' });

    const recipientList = parseEmailRecipients(recipients || recipient_email || 'acctcm06@gmail.com');
    const recipientsStr = recipientList.join(', ');

    const { site, start_date: sDate, end_date: eDate, period_label: periodLabel, workers_summary: summaries, records, workers, advances, public_holidays: phs, totals } = sheetData;
    const wMap = {};
    workers.forEach(w => { wMap[w.id] = w; });

    const subject = `Attendance Sheet, Hours & Advances: ${site.name} (${sDate} to ${eDate}) [${totals.total_net_hours}h${totals.total_advance_rm > 0 ? ` | Advances: RM ${totals.total_advance_rm.toFixed(2)}` : ''}]`;

    let textReport = `==========================================================\n`;
    textReport += `SITE ATTENDANCE SHEET, HOURS & ADVANCES — ${site.name.toUpperCase()}\n`;
    textReport += `Period: ${periodLabel}\n`;
    textReport += `Date Range: ${sDate} to ${eDate} (${sheetData.total_days} calendar days)\n`;
    textReport += `Site Shift Pattern: ${site.working_days_pattern} (${site.working_time_start} - ${site.working_time_end}, ${site.break_time_minutes ?? 60}m unpaid break EXCLUDED)\n`;
    textReport += `Public Holidays in Period: ${phs.length}${phs.length > 0 ? ' (' + phs.map(p => `${p.holiday_date.substring(0, 10)} ${p.name}`).join(', ') + ')' : ''}\n`;
    textReport += `Recipients: ${recipientsStr}\n`;
    textReport += `Generated: ${new Date().toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur' })}\n`;
    textReport += `==========================================================\n\n`;

    textReport += `SUMMARY TOTALS:\n`;
    textReport += `- Total Workers: ${totals.total_workers}\n`;
    textReport += `- Total Days Attended: ${totals.total_attended_days} days\n`;
    textReport += `- TOTAL HOURS WORKED (EXCL. BREAK): ${totals.total_net_hours} hours\n`;
    textReport += `- Absent Days: ${totals.total_absent_days} | Half Days: ${totals.total_half_days} | Leave: ${totals.total_leave_days}\n`;
    textReport += `- Late Hours: ${totals.total_late_hours}h | OT 1.5x: ${totals.total_ot_15_hours}h | OT 2.0x: ${totals.total_ot_20_hours}h (Total OT: ${totals.total_ot_hours}h)\n`;
    textReport += `>>> TOTAL ADVANCE REQUESTED: RM ${totals.total_advance_rm.toFixed(2)} (${totals.total_advance_count} request${totals.total_advance_count === 1 ? '' : 's'}) <<<\n\n`;

    textReport += `----------------------------------------------------------\n`;
    textReport += `INDIVIDUAL WORKER SUMMARY (HOURS EXCL. BREAK & ADVANCES):\n`;
    textReport += `----------------------------------------------------------\n`;

    summaries.forEach((w, idx) => {
      textReport += `\n${idx + 1}. ${w.worker_name} (${w.employee_code || 'Worker'}) — ${w.worker_type}\n`;
      textReport += `   - Days Attended: ${w.days_formula}\n`;
      textReport += `   - Total Hours Worked (Excl. Break): ${w.total_net_hours} hours${w.missing_out_days > 0 ? ` (${w.missing_out_days} day(s) missing Time Out)` : ''}\n`;
      textReport += `   - Breakdown: Present ${w.present_count}d | Absent ${w.absent_count}d | Half Day ${w.half_day_count}d | Leave ${w.leave_count}d\n`;
      textReport += `   - Late: ${w.total_late_hours}h | OT 1.5x: ${w.ot_15_hours}h | OT 2.0x: ${w.ot_20_hours}h\n`;
      if (w.advance_total_rm > 0) {
        const advDetail = w.advance_items
          .map(a => `${a.request_date}: RM ${a.amount.toFixed(2)}${a.remarks ? ` (${a.remarks})` : ''}`)
          .join('; ');
        textReport += `   >>> ADVANCE REQUESTED: RM ${w.advance_total_rm.toFixed(2)} [${advDetail}] <<<\n`;
      } else {
        textReport += `   - Advance Requested: RM 0.00\n`;
      }
    });

    if (records.length > 0) {
      textReport += `\n----------------------------------------------------------\n`;
      textReport += `DAILY TIME IN / TIME OUT & HOURS WORKED (EXCL. BREAK):\n`;
      textReport += `----------------------------------------------------------\n`;
      records.forEach(r => {
        const w = wMap[r.worker_id] || { name: `Worker #${r.worker_id}`, employee_code: '' };
        const inStr = r.in_time || '--:--';
        const outStr = r.out_time || (r.missing_out ? 'MISSING' : '--:--');
        const hrsStr = r.missing_out ? 'Pending Out' : `${Number(r.net_hours_worked || 0).toFixed(2)}h`;
        const otPart = Number(r.ot_hours) > 0 ? ` | OT: ${r.ot_hours}h` : '';
        textReport += `${r.attendance_date} | ${w.name} (${w.employee_code || '—'}) | ${r.status} | In: ${inStr} | Out: ${outStr} | Net: ${hrsStr}${otPart}\n`;
      });
    }

    if (advances.length > 0) {
      textReport += `\n----------------------------------------------------------\n`;
      textReport += `ITEMIZED ADVANCE REQUESTS (${sDate} to ${eDate}):\n`;
      textReport += `----------------------------------------------------------\n`;
      advances.forEach((a, i) => {
        textReport += `${i + 1}. ${a.request_date} | ${a.worker_name} (${a.employee_code || '—'}) | RM ${a.amount.toFixed(2)}${a.remarks ? ` — ${a.remarks}` : ''}\n`;
      });
      textReport += `TOTAL ADVANCES: RM ${totals.total_advance_rm.toFixed(2)}\n`;
    }

    if (notes) {
      textReport += `\n----------------------------------------------------------\n`;
      textReport += `OPS EXECUTIVE REMARKS:\n${notes}\n`;
    }

    textReport += `\n==========================================================\n`;
    textReport += `Prepared by OPS Executive for Accounts & Million Payroll processing.\n`;

    const dispatchPayload = {
      site_name: site.name,
      start_date: sDate,
      end_date: eDate,
      period_label: periodLabel,
      recipients: recipientList,
      workers_summary: summaries,
      advances,
      totals,
      notes: notes || '',
      generated_at: new Date().toISOString()
    };

    await pool.query(
      `INSERT INTO attendance_dispatches (site_id, start_date, end_date, recipients, report_data, sent_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [Number(site_id), sDate, eDate, recipientsStr, JSON.stringify(dispatchPayload)]
    );

    const toParam = recipientList.join(',');
    const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(toParam)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(textReport)}`;
    const mailtoUrl = `mailto:${toParam}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(textReport)}`;

    let smtpDispatched = false;
    let smtpError = null;
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        const [accountsBuf, millionBuf] = await Promise.all([
          buildAccountsExcelBuffer(sheetData),
          buildMillionPayrollExcelBuffer(sheetData)
        ]);
        const safeSite = sanitizeFilename(site.name);
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: parseInt(process.env.SMTP_PORT || '587', 10),
          secure: process.env.SMTP_SECURE === 'true',
          auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
          }
        });

        await transporter.sendMail({
          from: process.env.SMTP_FROM || `"OPS Attendance" <${process.env.SMTP_USER}>`,
          to: recipientsStr,
          subject,
          text: textReport,
          attachments: [
            {
              filename: `Accounts_Attendance_${safeSite}_${sDate}_to_${eDate}.xlsx`,
              content: Buffer.from(accountsBuf)
            },
            {
              filename: `Million_Payroll_Import_${safeSite}_${sDate}_to_${eDate}.xlsx`,
              content: Buffer.from(millionBuf)
            }
          ]
        });
        smtpDispatched = true;
      } catch (err) {
        console.warn('SMTP dispatch error:', err.message);
        smtpError = err.message;
      }
    }

    return res.json({
      success: true,
      recipients: recipientList,
      target_email: recipientsStr,
      subject,
      smtp_dispatched: smtpDispatched,
      smtp_error: smtpError,
      gmail_url: gmailUrl,
      mailto_url: mailtoUrl,
      report_text: textReport,
      message: smtpDispatched
        ? `Attendance sheet & Excel files sent via SMTP directly to ${recipientsStr}!`
        : `Attendance sheet recorded for ${recipientsStr}. Open Gmail compose to send immediately (attach the Excel files if needed).`,
      report: dispatchPayload
    });
  } catch (error) {
    console.error('Error in /api/operations/attendance/send-email', error);
    return res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

// ==========================================
// LEGACY & REAL-TIME SWIPE ACTIVITY LOG
// ==========================================

// Summary metrics (Dashboard top cards)
router.get('/api/operations/summary', async function (_req, res) {
  try {
    const [sitesRes, workersRes, attRes, checkinsRes, advRes] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM sites'),
      pool.query('SELECT COUNT(*)::int AS count FROM cleaners'),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'Present')::int AS present_count,
          COUNT(*) FILTER (WHERE status = 'Absent')::int AS absent_count,
          COUNT(*) FILTER (WHERE status = 'Half Day')::int AS half_day_count,
          COUNT(*) FILTER (WHERE status = 'OT')::int AS ot_count
        FROM daily_attendance
        WHERE attendance_date = CURRENT_DATE
      `),
      pool.query(`
        SELECT
          COUNT(*)::int AS total_checkins,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
          COUNT(*) FILTER (WHERE status = 'approved')::int AS approved_count,
          COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected_count
        FROM checkins
      `),
      pool.query(`
        SELECT
          COALESCE(SUM(amount), 0)::float8 AS month_advance_total,
          COUNT(*)::int AS month_advance_count
        FROM worker_advances
        WHERE date_trunc('month', request_date) = date_trunc('month', CURRENT_DATE)
      `)
    ]);

    return res.json({
      site_count: sitesRes.rows[0].count,
      cleaner_count: workersRes.rows[0].count,
      today_present: attRes.rows[0].present_count,
      today_absent: attRes.rows[0].absent_count,
      today_half_day: attRes.rows[0].half_day_count,
      today_ot: attRes.rows[0].ot_count,
      total_checkins: checkinsRes.rows[0].total_checkins,
      pending_count: checkinsRes.rows[0].pending_count,
      approved_count: checkinsRes.rows[0].approved_count,
      rejected_count: checkinsRes.rows[0].rejected_count,
      month_advance_total: Number(Number(advRes.rows[0].month_advance_total || 0).toFixed(2)),
      month_advance_count: advRes.rows[0].month_advance_count || 0
    });
  } catch (error) {
    console.error('Error in /api/operations/summary', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Attendance swipes log (Mobile clock-ins & PIC approvals)
router.get('/api/operations/attendance', async function (req, res) {
  try {
    const { site_id, status, date, search } = req.query;
    let query = `
      SELECT ci.id, ci.cleaner_id, ci.site_id, ci.status, ci.action_type, ci.remark,
             ci.distance_meters, ci.latitude, ci.longitude, ci.location_address,
             ci.created_at, ci.decided_at, ci.approval_token,
             (ci.photo_data IS NOT NULL) AS has_photo,
             cl.name AS cleaner_name, cl.employee_code, cl.worker_type,
             s.name AS site_name, COALESCE(s.site_type, 'external') AS site_type,
             COALESCE(s.pic_name, p.name) AS pic_name,
             COALESCE(s.pic_phone, p.whatsapp_number) AS pic_whatsapp
      FROM checkins ci
      JOIN cleaners cl ON cl.id = ci.cleaner_id
      JOIN sites s ON s.id = ci.site_id
      LEFT JOIN pics p ON p.id = ci.pic_id
      WHERE 1=1
    `;
    const params = [];

    if (site_id) {
      params.push(site_id);
      query += ` AND ci.site_id = $${params.length}`;
    }
    if (status) {
      params.push(status);
      query += ` AND ci.status = $${params.length}`;
    }
    if (date) {
      params.push(date);
      query += ` AND DATE(ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur') = $${params.length}::date`;
    }
    if (search) {
      params.push(`%${search.trim()}%`);
      query += ` AND (cl.name ILIKE $${params.length} OR cl.employee_code ILIKE $${params.length} OR s.name ILIKE $${params.length})`;
    }

    query += ' ORDER BY ci.created_at DESC LIMIT 200';

    const { rows } = await pool.query(query, params);
    return res.json({ rows });
  } catch (error) {
    console.error('Error in /api/operations/attendance', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Internal Cleaners & Drivers Location Log (Read-Only View — Timemark-style Address & GPS)
router.get('/api/operations/internal-locations', async function (req, res) {
  try {
    const { site_id, worker_id, action_type, status, start_date, end_date, search } = req.query;
    let query = `
      SELECT ci.id, ci.cleaner_id, ci.site_id, ci.status, ci.action_type, ci.remark,
             ci.latitude, ci.longitude, ci.location_address,
             ci.created_at, ci.decided_at, ci.approval_token,
             (ci.photo_data IS NOT NULL) AS has_photo,
             cl.name AS cleaner_name, cl.employee_code, cl.worker_type,
             s.name AS site_name, COALESCE(s.site_type, 'external') AS site_type,
             COALESCE(s.pic_name, p.name) AS pic_name,
             COALESCE(s.pic_phone, p.whatsapp_number) AS pic_whatsapp
      FROM checkins ci
      JOIN cleaners cl ON cl.id = ci.cleaner_id
      JOIN sites s ON s.id = ci.site_id
      LEFT JOIN pics p ON p.id = ci.pic_id
      WHERE COALESCE(s.site_type, 'external') = 'internal'
    `;
    const params = [];

    if (site_id) {
      params.push(Number(site_id));
      query += ` AND ci.site_id = $${params.length}`;
    }
    if (worker_id) {
      params.push(Number(worker_id));
      query += ` AND ci.cleaner_id = $${params.length}`;
    }
    if (action_type) {
      params.push(action_type);
      query += ` AND ci.action_type = $${params.length}`;
    }
    if (status) {
      params.push(status);
      query += ` AND ci.status = $${params.length}`;
    }
    if (start_date) {
      params.push(start_date);
      query += ` AND DATE(ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur') >= $${params.length}::date`;
    }
    if (end_date) {
      params.push(end_date);
      query += ` AND DATE(ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur') <= $${params.length}::date`;
    }
    if (search) {
      params.push(`%${search.trim()}%`);
      query += ` AND (cl.name ILIKE $${params.length} OR cl.employee_code ILIKE $${params.length} OR COALESCE(ci.location_address, '') ILIKE $${params.length})`;
    }

    query += ' ORDER BY ci.created_at DESC LIMIT 300';

    const { rows } = await pool.query(query, params);
    return res.json({ rows });
  } catch (error) {
    console.error('Error in /api/operations/internal-locations', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Fetch single check-in selfie + location metadata for Timemark-style preview modal
router.get('/api/operations/checkin-photo/:id', async function (req, res) {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid check-in ID' });

    const { rows } = await pool.query(
      `SELECT ci.id, ci.photo_data, ci.latitude, ci.longitude, ci.location_address,
              ci.action_type, ci.status, ci.remark, ci.created_at,
              cl.name AS cleaner_name, cl.employee_code, cl.worker_type,
              s.name AS site_name, COALESCE(s.site_type, 'external') AS site_type
       FROM checkins ci
       JOIN cleaners cl ON cl.id = ci.cleaner_id
       JOIN sites s ON s.id = ci.site_id
       WHERE ci.id = $1`,
      [id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Check-in not found' });
    return res.json(rows[0]);
  } catch (error) {
    console.error('Error in /api/operations/checkin-photo/:id', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Test WhatsApp link
router.post('/api/operations/test-whatsapp', async function (req, res) {
  try {
    const number = req.body.number || '60177489628';
    const cleanNum = normalizeWhatsAppNumber(number);
    const testMessage = `🔔 Attendance System Test: Direct WhatsApp link verified for +${cleanNum}! ✅`;
    const shareUrl = `https://wa.me/${cleanNum}?text=${encodeURIComponent(testMessage)}`;

    return res.json({
      connected: true,
      direct_mode: true,
      target: cleanNum,
      share_url: shareUrl,
      send_success: true
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Database storage & selfie retention status
router.get('/api/operations/storage-stats', async function (_req, res) {
  try {
    const retentionDays = Math.max(1, parseInt(process.env.SELFIE_RETENTION_DAYS || '60', 10));
    const [dbSizeRes, checkinsRes, attRes] = await Promise.all([
      pool.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size_pretty, pg_database_size(current_database()) AS db_size_bytes`),
      pool.query(`SELECT COUNT(*)::int AS total_checkins, COUNT(photo_data)::int AS active_selfies FROM checkins`),
      pool.query(`SELECT COUNT(*)::int AS daily_attendance_rows FROM daily_attendance`)
    ]);

    return res.json({
      db_size_pretty: dbSizeRes.rows[0].db_size_pretty,
      db_size_bytes: Number(dbSizeRes.rows[0].db_size_bytes),
      total_checkins: checkinsRes.rows[0].total_checkins,
      active_selfies: checkinsRes.rows[0].active_selfies,
      daily_attendance_rows: attRes.rows[0].daily_attendance_rows,
      selfie_retention_days: retentionDays
    });
  } catch (err) {
    console.error('Error in /api/operations/storage-stats', err);
    return res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 90-DAY CYCLE ARCHIVE (CLOCK-IN/OUT + ADVANCES) & STRICT DAY 1-90 SAFE WIPE
// Holds data until OPS downloads Excel archive; wipes ONLY Day 1..90 (NEVER Day 91+!)
// ==========================================
const CLOCKIN_ARCHIVE_DAYS = Math.max(1, parseInt(process.env.CLOCKIN_ARCHIVE_DAYS || '90', 10));

function addDaysYmd(ymd, deltaDays) {
  const [y, m, d] = String(ymd).substring(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function diffDaysYmd(ymdA, ymdB) {
  const [ya, ma, da] = String(ymdA).substring(0, 10).split('-').map(Number);
  const [yb, mb, db] = String(ymdB).substring(0, 10).split('-').map(Number);
  const ta = Date.UTC(ya, ma - 1, da);
  const tb = Date.UTC(yb, mb - 1, db);
  return Math.floor((ta - tb) / (24 * 60 * 60 * 1000));
}

async function getAppConfigMap(keys) {
  const res = await pool.query('SELECT key, value FROM app_config WHERE key = ANY($1::text[])', [keys]);
  const map = {};
  res.rows.forEach(r => { map[r.key] = r.value; });
  return map;
}

async function setAppConfig(key, value) {
  await pool.query(
    `INSERT INTO app_config (key, value)
     VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, String(value)]
  );
}

async function deleteAppConfig(keys) {
  await pool.query('DELETE FROM app_config WHERE key = ANY($1::text[])', [keys]);
}

async function computeArchiveCycleState() {
  const [dbSizeRes, dateBoundsRes, cfg] = await Promise.all([
    pool.query(`
      SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size_pretty,
             pg_database_size(current_database()) AS db_size_bytes,
             (NOW() AT TIME ZONE 'Asia/Kuala_Lumpur')::date::text AS today_myt
    `),
    pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM checkins) AS total_checkins,
        (SELECT MIN((created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date)::text FROM checkins) AS oldest_checkin_date,
        (SELECT MAX((created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date)::text FROM checkins) AS newest_checkin_date,
        (SELECT COUNT(*)::int FROM worker_advances) AS total_advances,
        (SELECT COALESCE(SUM(amount), 0)::float8 FROM worker_advances) AS total_advances_rm,
        (SELECT MIN(request_date)::text FROM worker_advances) AS oldest_advance_date
    `),
    getAppConfigMap([
      'archive_cycle_start_date',
      'last_clockin_archive_download_at',
      'last_clockin_wipe_at',
      'last_clockin_wipe_count',
      'last_advances_wipe_count'
    ])
  ]);

  const todayMyt = dbSizeRes.rows[0].today_myt;
  const bounds = dateBoundsRes.rows[0];

  // Determine exact 90-day cycle start date:
  // Priority: stored cycle start date -> earliest data date -> today
  let cycleStart = cfg.archive_cycle_start_date;
  if (!cycleStart || !isValidYmd(cycleStart)) {
    const candidates = [bounds.oldest_checkin_date, bounds.oldest_advance_date].filter(Boolean).sort();
    cycleStart = candidates[0] || todayMyt;
  }

  // Exact 90-day window inclusive: Day 1 (cycleStart) through Day 90 (cycleStart + 89 days)
  // Day 91 (cycleStart + 90 days) and onwards are NEVER touched by the 90-day wipe!
  const cycleEnd = addDaysYmd(cycleStart, CLOCKIN_ARCHIVE_DAYS - 1);
  const day91Date = addDaysYmd(cycleStart, CLOCKIN_ARCHIVE_DAYS);
  const daysElapsed = Math.max(1, diffDaysYmd(todayMyt, cycleStart) + 1);
  const cycleCompleted = todayMyt >= day91Date; // True starting Day 91 onwards
  const daysRemaining = cycleCompleted ? 0 : Math.max(0, CLOCKIN_ARCHIVE_DAYS - daysElapsed);

  const [cycleCheckinsRes, cycleAdvRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date <= $1::date)::int AS cycle_checkins_count,
         COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date > $1::date)::int AS protected_day91_checkins_count
       FROM checkins`,
      [cycleEnd]
    ),
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE request_date <= $1::date)::int AS cycle_advances_count,
         COALESCE(SUM(amount) FILTER (WHERE request_date <= $1::date), 0)::float8 AS cycle_advances_rm,
         COUNT(*) FILTER (WHERE request_date > $1::date)::int AS protected_day91_advances_count
       FROM worker_advances`,
      [cycleEnd]
    )
  ]);

  const cc = cycleCheckinsRes.rows[0];
  const ca = cycleAdvRes.rows[0];

  const dbBytes = Number(dbSizeRes.rows[0].db_size_bytes || 0);
  const dbMb = Number((dbBytes / (1024 * 1024)).toFixed(2));
  const lastDownloadAt = cfg.last_clockin_archive_download_at || null;
  const downloadRecent = lastDownloadAt
    ? (Date.now() - new Date(lastDownloadAt).getTime()) < 24 * 60 * 60 * 1000
    : false;

  return {
    archive_days: CLOCKIN_ARCHIVE_DAYS,
    today_myt: todayMyt,
    cycle_start: cycleStart,
    cycle_end: cycleEnd,
    day91_date: day91Date,
    days_elapsed: daysElapsed,
    days_remaining: daysRemaining,
    cycle_completed: cycleCompleted,
    db_size_pretty: dbSizeRes.rows[0].db_size_pretty,
    db_size_bytes: dbBytes,
    db_size_mb: dbMb,
    total_checkins: bounds.total_checkins,
    total_advances: bounds.total_advances,
    total_advances_rm: Number(Number(bounds.total_advances_rm || 0).toFixed(2)),
    cycle_checkins_count: cc.cycle_checkins_count,
    cycle_advances_count: ca.cycle_advances_count,
    cycle_advances_rm: Number(Number(ca.cycle_advances_rm || 0).toFixed(2)),
    protected_day91_checkins_count: cc.protected_day91_checkins_count,
    protected_day91_advances_count: ca.protected_day91_advances_count,
    // Keep legacy fields for backwards compatibility
    old_checkins_count: cycleCompleted ? cc.cycle_checkins_count : 0,
    oldest_checkin_date: bounds.oldest_checkin_date || null,
    newest_checkin_date: bounds.newest_checkin_date || null,
    cutoff_date: cycleEnd,
    needs_archive_action: cycleCompleted,
    last_downloaded_at: lastDownloadAt,
    download_verified_recently: downloadRecent,
    last_wiped_at: cfg.last_clockin_wipe_at || null,
    last_wiped_count: cfg.last_clockin_wipe_count ? Number(cfg.last_clockin_wipe_count) : 0,
    last_advances_wiped_count: cfg.last_advances_wipe_count ? Number(cfg.last_advances_wipe_count) : 0
  };
}

// Check 90-day cycle archive status (Clock-In/Out + Advances + Day 1..90 countdown)
router.get('/api/operations/archive/status', async function (_req, res) {
  try {
    const status = await computeArchiveCycleState();
    return res.json(status);
  } catch (err) {
    console.error('Error in /api/operations/archive/status', err);
    return res.status(500).json({ error: err.message });
  }
});

// Download Overall Archive Excel (.xlsx) with BOTH Clock-In/Out AND Advances + Site & Cleaner Filters
router.get('/api/operations/archive/download-clockin-excel', async function (req, res) {
  try {
    const scope = (req.query.scope === 'cycle_90' || req.query.scope === 'older_than_90') ? 'cycle_90' : 'all';
    const cycleState = await computeArchiveCycleState();

    // 1. Query Clock-In & Clock-Out sorted cleanly by Site Name -> Cleaner Name -> Date -> Time
    let ciQuery = `
      SELECT
        s.name AS site_name,
        COALESCE(cl.employee_code, '') AS employee_code,
        cl.name AS employee_name,
        COALESCE(cl.worker_type, 'Cleaner') AS worker_type,
        TO_CHAR(ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') AS clock_date,
        TO_CHAR(ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur', 'HH24:MI:SS') AS clock_time,
        CASE WHEN ci.action_type = 'time_out' THEN 'TIME OUT' ELSE 'TIME IN' END AS clock_action,
        ci.status AS approval_status,
        COALESCE(s.pic_name, p.name, '') AS pic_name,
        COALESCE(ci.remark, '') AS remark
      FROM checkins ci
      JOIN cleaners cl ON cl.id = ci.cleaner_id
      JOIN sites s ON s.id = ci.site_id
      LEFT JOIN pics p ON p.id = ci.pic_id
    `;
    const ciParams = [];
    if (scope === 'cycle_90') {
      ciParams.push(cycleState.cycle_end);
      ciQuery += ` WHERE (ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date <= $1::date`;
    }
    ciQuery += ` ORDER BY s.name ASC, cl.name ASC, ci.created_at ASC, ci.id ASC`;

    // 2. Query Cleaner Advances sorted cleanly by Site Name -> Cleaner Name -> Date
    let advQuery = `
      SELECT
        s.name AS site_name,
        COALESCE(cl.employee_code, '') AS employee_code,
        cl.name AS employee_name,
        COALESCE(cl.worker_type, 'Cleaner') AS worker_type,
        a.request_date::text AS request_date,
        a.amount::float8 AS amount,
        COALESCE(a.remarks, '') AS remarks
      FROM worker_advances a
      JOIN cleaners cl ON cl.id = a.worker_id
      JOIN sites s ON s.id = a.site_id
    `;
    const advParams = [];
    if (scope === 'cycle_90') {
      advParams.push(cycleState.cycle_end);
      advQuery += ` WHERE a.request_date <= $1::date`;
    }
    advQuery += ` ORDER BY s.name ASC, cl.name ASC, a.request_date ASC, a.id ASC`;

    const [ciRes, advRes] = await Promise.all([
      pool.query(ciQuery, ciParams),
      pool.query(advQuery, advParams)
    ]);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'OPS Attendance System — 90-Day Archive';
    wb.created = new Date();

    // ---- SHEET 1: Clock_In_Out (with Site Name & Cleaner Name AutoFilters + Frozen Header) ----
    const ws1 = wb.addWorksheet('Clock_In_Out');
    const ciHeaders = [
      'Site Name',
      'Emp No',
      'Cleaner / Employee Name',
      'Category',
      'Date',
      'Time (MYT)',
      'Clock Action',
      'Approval Status',
      'PIC Name',
      'Remark'
    ];
    const hRow1 = ws1.addRow(ciHeaders);
    hRow1.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hRow1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };

    ciRes.rows.forEach((r, idx) => {
      const row = ws1.addRow([
        r.site_name,
        String(r.employee_code || ''),
        r.employee_name,
        r.worker_type,
        r.clock_date,
        r.clock_time,
        r.clock_action,
        r.approval_status,
        r.pic_name,
        r.remark
      ]);
      row.getCell(2).numFmt = '@';
      if (idx % 2 === 1) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
    });

    const ciLastRow = Math.max(1, 1 + ciRes.rows.length);
    ws1.autoFilter = { from: 'A1', to: `J${ciLastRow}` };
    ws1.views = [{ state: 'frozen', ySplit: 1 }];
    ws1.columns = [
      { width: 22 }, { width: 13 }, { width: 24 }, { width: 16 }, { width: 13 },
      { width: 12 }, { width: 13 }, { width: 15 }, { width: 18 }, { width: 30 }
    ];

    // ---- SHEET 2: Advance_Requests_RM (with Site Name & Cleaner Name AutoFilters + Frozen Header) ----
    const ws2 = wb.addWorksheet('Advance_Requests_RM');
    const advHeaders = [
      'Site Name',
      'Emp No',
      'Cleaner / Employee Name',
      'Category',
      'Request Date',
      'Advance Amount (RM)',
      'Remarks'
    ];
    const hRow2 = ws2.addRow(advHeaders);
    hRow2.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hRow2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB45309' } };

    let totalAdvRm = 0;
    advRes.rows.forEach((a, idx) => {
      const amt = Number(Number(a.amount || 0).toFixed(2));
      totalAdvRm += amt;
      const row = ws2.addRow([
        a.site_name,
        String(a.employee_code || ''),
        a.employee_name,
        a.worker_type,
        a.request_date.substring(0, 10),
        amt,
        a.remarks
      ]);
      row.getCell(2).numFmt = '@';
      row.getCell(6).numFmt = '#,##0.00';
      if (idx % 2 === 1) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
      }
    });

    const advLastDataRow = Math.max(1, 1 + advRes.rows.length);
    ws2.autoFilter = { from: 'A1', to: `G${advLastDataRow}` };
    ws2.views = [{ state: 'frozen', ySplit: 1 }];

    // Add summary total row below filter range when rows exist
    if (advRes.rows.length > 0) {
      const totRow = ws2.addRow([
        'TOTAL', '', `${advRes.rows.length} Advance Request(s)`, '', '', Number(totalAdvRm.toFixed(2)), ''
      ]);
      totRow.font = { bold: true };
      totRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
      totRow.getCell(6).numFmt = '#,##0.00';
    }

    ws2.columns = [
      { width: 22 }, { width: 13 }, { width: 24 }, { width: 16 }, { width: 14 }, { width: 22 }, { width: 32 }
    ];

    // Record download timestamp in app_config so backend verifies archive was downloaded before wipe
    await setAppConfig('last_clockin_archive_download_at', new Date().toISOString());

    const scopeTag = scope === 'cycle_90'
      ? `90DayCycle_${cycleState.cycle_start}_to_${cycleState.cycle_end}`
      : `AllRecords_${cycleState.today_myt}`;
    const filename = `ClockInOut_and_Advances_${scopeTag}.xlsx`;
    const buffer = await wb.xlsx.writeBuffer();

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
  } catch (err) {
    console.error('Error in /api/operations/archive/download-clockin-excel', err);
    return res.status(500).json({ error: 'Failed to generate Clock-In/Out & Advances archive: ' + err.message });
  }
});

// Safely wipe Clock-In/Out + Advances:
// - mode = 'cycle_90' (default): Deletes ONLY Day 1..90 (<= cycle_end), NEVER Day 91+, advances cycle to Day 91!
// - mode = 'reset_all_and_start_90': Wipes current test Clock-In/Out + Advances and starts Day 1 of 90 today!
router.post('/api/operations/archive/wipe-old-clockins', async function (req, res) {
  const client = await pool.connect();
  try {
    const { confirm, mode } = req.body || {};
    const wipeMode = mode === 'reset_all_and_start_90' ? 'reset_all_and_start_90' : 'cycle_90';

    if (confirm !== true) {
      return res.status(400).json({ error: 'Explicit confirmation is required before wiping data.' });
    }

    const state = await computeArchiveCycleState();

    // Safety Guardrail: Must download Excel archive within last 24 hours BEFORE wiping
    if (!state.download_verified_recently) {
      return res.status(400).json({
        error: 'Safety Lock: Please download the Clock-In/Out & Advances Excel archive FIRST before wiping data.'
      });
    }

    if (wipeMode === 'cycle_90' && !state.cycle_completed) {
      return res.status(400).json({
        error: `Current 90-day cycle (${state.cycle_start} to ${state.cycle_end}) is on Day ${state.days_elapsed} of ${state.archive_days}. Data is held until Day 90 completes (or use "Reset & Start Fresh 90-Day Count" to wipe current test data).`
      });
    }

    await client.query('BEGIN');

    let deletedCheckins = 0;
    let deletedAdvances = 0;
    let nextCycleStart = state.day91_date;

    if (wipeMode === 'reset_all_and_start_90') {
      // Wipe all current test clock-in/out & advances and start a brand-new Day 1 of 90 today
      const delCi = await client.query('DELETE FROM checkins');
      const delAdv = await client.query('DELETE FROM worker_advances');
      deletedCheckins = delCi.rowCount || 0;
      deletedAdvances = delAdv.rowCount || 0;
      nextCycleStart = state.today_myt;
    } else {
      // STRICT 90-DAY BOUNDARY: Delete ONLY records on or before cycle_end (Day 1..90).
      // Day 91 (day91_date) and onwards are 100% PROTECTED and untouched!
      const delCi = await client.query(
        `DELETE FROM checkins
         WHERE (created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date <= $1::date`,
        [state.cycle_end]
      );
      const delAdv = await client.query(
        `DELETE FROM worker_advances
         WHERE request_date <= $1::date`,
        [state.cycle_end]
      );
      deletedCheckins = delCi.rowCount || 0;
      deletedAdvances = delAdv.rowCount || 0;
      nextCycleStart = state.day91_date;
    }

    // Advance cycle_start_date to Day 91 (or today for fresh reset) & reset download lock for next cycle
    const nowIso = new Date().toISOString();
    await client.query(
      `INSERT INTO app_config (key, value) VALUES
         ('archive_cycle_start_date', $1),
         ('last_clockin_wipe_at', $2),
         ('last_clockin_wipe_count', $3),
         ('last_advances_wipe_count', $4)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [nextCycleStart, nowIso, String(deletedCheckins), String(deletedAdvances)]
    );
    await client.query(`DELETE FROM app_config WHERE key = 'last_clockin_archive_download_at'`);

    await client.query('COMMIT');

    const newState = await computeArchiveCycleState();

    const msg = wipeMode === 'reset_all_and_start_90'
      ? `Clean reset complete! Wiped ${deletedCheckins} clock-in/out swipe(s) & ${deletedAdvances} advance(s). New 90-day counter started today (${newState.cycle_start} → ${newState.cycle_end}).`
      : `Wiped ONLY 90-day cycle (${state.cycle_start} to ${state.cycle_end}): ${deletedCheckins} clock-in/out swipe(s) & ${deletedAdvances} advance(s). Day 91+ (${state.day91_date} onwards) untouched (${newState.total_checkins} swipe(s) & ${newState.total_advances} advance(s) preserved)!`;

    return res.json({
      success: true,
      mode: wipeMode,
      wiped_window: wipeMode === 'cycle_90' ? { start: state.cycle_start, end: state.cycle_end } : 'all_current_test_data',
      deleted_count: deletedCheckins,
      deleted_checkins: deletedCheckins,
      deleted_advances: deletedAdvances,
      remaining_checkins: newState.total_checkins,
      remaining_advances: newState.total_advances,
      next_cycle_start: newState.cycle_start,
      next_cycle_end: newState.cycle_end,
      db_size_pretty: newState.db_size_pretty,
      message: msg
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error in /api/operations/archive/wipe-old-clockins', err);
    return res.status(500).json({ error: 'Failed to wipe data: ' + err.message });
  } finally {
    client.release();
  }
});

module.exports = router;
