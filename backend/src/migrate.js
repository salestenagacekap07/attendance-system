const { pool } = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Update sites table
    const siteCols = [
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS pic_name TEXT;',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS pic_phone TEXT;',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS pic_email TEXT;',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS opening_date DATE DEFAULT CURRENT_DATE;',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS working_days_pattern TEXT DEFAULT \'Mon-Fri\';',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS working_time_start TEXT DEFAULT \'09:00\';',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS working_time_end TEXT DEFAULT \'17:00\';',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS break_time_minutes INTEGER DEFAULT 60;',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS allowed_worker_types JSONB DEFAULT \'["Cleaner", "General Worker", "Landscaper"]\'::jsonb;',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS landscaper_salary_type TEXT DEFAULT \'monthly\';',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS state TEXT DEFAULT \'Selangor\';',
      'ALTER TABLE sites ADD COLUMN IF NOT EXISTS site_type TEXT NOT NULL DEFAULT \'external\';',
      'ALTER TABLE sites ALTER COLUMN latitude DROP NOT NULL;',
      'ALTER TABLE sites ALTER COLUMN longitude DROP NOT NULL;',
      'ALTER TABLE checkins ADD COLUMN IF NOT EXISTS location_address TEXT;',
      'CREATE INDEX IF NOT EXISTS idx_checkins_site_created ON checkins(site_id, created_at DESC);'
    ];
    for (const sql of siteCols) {
      await client.query(sql);
    }

    // Sync existing pics to sites if empty
    await client.query(`
      UPDATE sites s
      SET pic_name = COALESCE(s.pic_name, p.name),
          pic_phone = COALESCE(s.pic_phone, p.whatsapp_number)
      FROM pics p
      WHERE p.site_id = s.id AND (s.pic_name IS NULL OR s.pic_phone IS NULL);
    `);

    // 2. Update cleaners (workers) table
    const workerCols = [
      'ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS worker_type TEXT DEFAULT \'Cleaner\';',
      'ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS salary_type TEXT DEFAULT \'monthly\';',
      'ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS base_salary NUMERIC(10,2) DEFAULT 1500.00;',
      'ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS phone TEXT;',
      'ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS status TEXT DEFAULT \'active\';'
    ];
    for (const sql of workerCols) {
      await client.query(sql);
    }

    // 3. Create daily_attendance table
    await client.query(`
      CREATE TABLE IF NOT EXISTS daily_attendance (
        id SERIAL PRIMARY KEY,
        site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        worker_id INTEGER NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
        attendance_date DATE NOT NULL,
        status TEXT NOT NULL DEFAULT 'Present',
        in_time TEXT,
        out_time TEXT,
        ot_hours NUMERIC(5,2) DEFAULT 0,
        late_hours NUMERIC(5,2) DEFAULT 0,
        remarks TEXT,
        source TEXT DEFAULT 'manual',
        created_at TIMESTAMPTZ DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now(),
        CONSTRAINT uq_site_worker_date UNIQUE (site_id, worker_id, attendance_date)
      );
      CREATE INDEX IF NOT EXISTS idx_daily_att_site_date ON daily_attendance(site_id, attendance_date);
      CREATE INDEX IF NOT EXISTS idx_daily_att_worker ON daily_attendance(worker_id, attendance_date);
    `);

    // 4. Create public_holidays table (State-aware: 'ALL' for National, or Malaysian state name)
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_holidays (
        id SERIAL PRIMARY KEY,
        holiday_date DATE NOT NULL,
        name TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'ALL'
      );
    `);

    await client.query(`ALTER TABLE public_holidays ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'ALL';`);

    // Upgrade legacy single-column UNIQUE(holiday_date) constraint to composite UNIQUE(holiday_date, state)
    // so different states can have different holidays on the same calendar date (e.g. Feb 1 FT Day vs Thaipusam)
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'public_holidays'::regclass
            AND conname = 'public_holidays_holiday_date_key'
        ) THEN
          ALTER TABLE public_holidays DROP CONSTRAINT public_holidays_holiday_date_key;
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'public_holidays'::regclass
            AND conname = 'uq_public_holidays_date_state'
        ) THEN
          ALTER TABLE public_holidays ADD CONSTRAINT uq_public_holidays_date_state UNIQUE (holiday_date, state);
        END IF;
      END $$;
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_public_holidays_state_date ON public_holidays(state, holiday_date);`);

    // Re-tag any previously added Sultan of Selangor Birthday row from 'ALL' -> 'Selangor'
    await client.query(`
      UPDATE public_holidays
      SET state = 'Selangor'
      WHERE holiday_date = '2026-12-11'
        AND LOWER(name) LIKE '%selangor%'
        AND state = 'ALL'
        AND NOT EXISTS (SELECT 1 FROM public_holidays WHERE holiday_date = '2026-12-11' AND state = 'Selangor');
    `);

    // Seed Malaysian national public holidays 2025 & 2026 (state = 'ALL')
    const holidays = [
      ['2025-01-01', 'New Year Day', 'ALL'],
      ['2025-01-29', 'Chinese New Year Day 1', 'ALL'],
      ['2025-01-30', 'Chinese New Year Day 2', 'ALL'],
      ['2025-02-11', 'Thaipusam', 'ALL'],
      ['2025-03-31', 'Hari Raya Aidilfitri Day 1', 'ALL'],
      ['2025-04-01', 'Hari Raya Aidilfitri Day 2', 'ALL'],
      ['2025-05-01', 'Labour Day', 'ALL'],
      ['2025-05-12', 'Wesak Day', 'ALL'],
      ['2025-06-02', 'YDPA Agong Birthday', 'ALL'],
      ['2025-06-07', 'Hari Raya Haji', 'ALL'],
      ['2025-06-27', 'Awal Muharram', 'ALL'],
      ['2025-08-31', 'National Day (Merdeka)', 'ALL'],
      ['2025-09-05', 'Maulidur Rasul', 'ALL'],
      ['2025-09-16', 'Malaysia Day', 'ALL'],
      ['2025-10-20', 'Deepavali', 'ALL'],
      ['2025-12-25', 'Christmas Day', 'ALL'],
      ['2026-01-01', 'New Year Day', 'ALL'],
      ['2026-02-01', 'Thaipusam', 'ALL'],
      ['2026-02-17', 'Chinese New Year Day 1', 'ALL'],
      ['2026-02-18', 'Chinese New Year Day 2', 'ALL'],
      ['2026-03-07', 'Nuzul Al-Quran', 'ALL'],
      ['2026-03-20', 'Hari Raya Aidilfitri Day 1', 'ALL'],
      ['2026-03-21', 'Hari Raya Aidilfitri Day 2', 'ALL'],
      ['2026-05-01', 'Labour Day', 'ALL'],
      ['2026-05-27', 'Hari Raya Haji', 'ALL'],
      ['2026-05-31', 'Wesak Day', 'ALL'],
      ['2026-06-01', 'YDPA Agong Birthday', 'ALL'],
      ['2026-06-17', 'Awal Muharram', 'ALL'],
      ['2026-08-26', 'Maulidur Rasul', 'ALL'],
      ['2026-08-31', 'National Day (Merdeka)', 'ALL'],
      ['2026-09-16', 'Malaysia Day', 'ALL'],
      ['2026-11-08', 'Deepavali', 'ALL'],
      ['2026-12-25', 'Christmas Day', 'ALL'],
      // Key 2026 Malaysian State-Specific Holidays
      ['2026-02-01', 'Federal Territory Day', 'Kuala Lumpur'],
      ['2026-02-01', 'Federal Territory Day', 'Putrajaya'],
      ['2026-02-01', 'Federal Territory Day', 'Labuan'],
      ['2026-03-23', 'Sultan of Johor Birthday', 'Johor'],
      ['2026-04-15', 'Declaration of Malacca as a Historical City', 'Melaka'],
      ['2026-08-24', 'Governor of Melaka Birthday', 'Melaka'],
      ['2026-07-07', 'George Town World Heritage City Day', 'Penang'],
      ['2026-07-11', 'Governor of Penang Birthday', 'Penang'],
      ['2026-12-11', 'Sultan of Selangor Birthday', 'Selangor']
    ];

    for (const [d, n, st] of holidays) {
      await client.query(`
        INSERT INTO public_holidays (holiday_date, name, state)
        VALUES ($1, $2, $3)
        ON CONFLICT (holiday_date, state) DO NOTHING;
      `, [d, n, st]);
    }

    // Fixed national holidays for future years (2027 through 2046)
    const fixedHolidays = [
      { m: '01', d: '01', name: 'New Year Day' },
      { m: '05', d: '01', name: 'Labour Day' },
      { m: '08', d: '31', name: 'National Day (Merdeka)' },
      { m: '09', d: '16', name: 'Malaysia Day' },
      { m: '12', d: '25', name: 'Christmas Day' }
    ];
    for (let y = 2027; y <= 2046; y++) {
      for (const h of fixedHolidays) {
        await client.query(`
          INSERT INTO public_holidays (holiday_date, name, state)
          VALUES ($1, $2, 'ALL')
          ON CONFLICT (holiday_date, state) DO NOTHING;
        `, [`${y}-${h.m}-${h.d}`, h.name]);
      }
    }

    // 5. Create payroll_reports table (retained for historical audit records)
    await client.query(`
      CREATE TABLE IF NOT EXISTS payroll_reports (
        id SERIAL PRIMARY KEY,
        site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        report_data JSONB NOT NULL,
        sent_to_email TEXT,
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT now()
      );
    `);

    // 6. Create worker_advances table (cleaner advance RM requests included in attendance sheet)
    await client.query(`
      CREATE TABLE IF NOT EXISTS worker_advances (
        id SERIAL PRIMARY KEY,
        site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        worker_id INTEGER NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
        request_date DATE NOT NULL DEFAULT CURRENT_DATE,
        amount NUMERIC(10, 2) NOT NULL CHECK (amount >= 0),
        remarks TEXT DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_worker_advances_site_date ON worker_advances(site_id, request_date);
      CREATE INDEX IF NOT EXISTS idx_worker_advances_worker_date ON worker_advances(worker_id, request_date);
    `);

    // 7. Create attendance_dispatches table (audit log for attendance sheets emailed to Accounts / others)
    await client.query(`
      CREATE TABLE IF NOT EXISTS attendance_dispatches (
        id SERIAL PRIMARY KEY,
        site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        recipients TEXT NOT NULL,
        report_data JSONB NOT NULL,
        sent_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_att_dispatches_site_dates ON attendance_dispatches(site_id, start_date, end_date);
    `);

    // 8. Ensure app_config exists (used to track 90-day archive downloads & wipes)
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Backfill existing approved checkins into daily_attendance so history is preserved
    await client.query(`
      INSERT INTO daily_attendance (site_id, worker_id, attendance_date, status, in_time, out_time, remarks, source)
      SELECT DISTINCT ON (ci.site_id, ci.cleaner_id, (ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date)
        ci.site_id,
        ci.cleaner_id AS worker_id,
        (ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date AS attendance_date,
        'Present' AS status,
        TO_CHAR(ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur', 'HH24:MI') AS in_time,
        NULL AS out_time,
        COALESCE(ci.remark, 'Verified via PIC WhatsApp approval') AS remarks,
        'pic_phone' AS source
      FROM checkins ci
      WHERE ci.status = 'approved' AND ci.action_type = 'time_in'
      ORDER BY ci.site_id, ci.cleaner_id, (ci.created_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date, ci.created_at ASC
      ON CONFLICT (site_id, worker_id, attendance_date) DO UPDATE
      SET in_time = EXCLUDED.in_time,
          status = 'Present',
          remarks = COALESCE(daily_attendance.remarks, EXCLUDED.remarks);
    `);

    await client.query('COMMIT');
    console.log('Migration completed successfully!');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', err);
    throw err;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  migrate().then(() => process.exit(0)).catch(() => process.exit(1));
}

module.exports = { migrate };
