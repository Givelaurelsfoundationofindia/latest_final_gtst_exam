const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

async function syncDatabases(dryRun = true) {
  const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  console.log(`=== COMPLETE SYNC RDS <-> SUPABASE (DryRun: ${dryRun}) ===`);

  // 1. CLASSES
  const { data: sbClasses } = await sb.from('classes').select('*');
  const rdsClasses = (await pool.query('SELECT * FROM classes')).rows;
  const rdsClsMap = new Map(rdsClasses.map(c => [c.id, c]));
  const sbClsMap = new Map((sbClasses || []).map(c => [c.id, c]));
  const clsToRds = (sbClasses || []).filter(c => !rdsClsMap.has(c.id));
  const clsToSb = rdsClasses.filter(c => !sbClsMap.has(c.id));
  console.log(`classes: ${clsToRds.length} missing in RDS, ${clsToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const c of clsToRds) {
      await pool.query(
        `INSERT INTO classes (id, exam_id, class_name, display_order, created_at)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [c.id, c.exam_id, c.class_name, c.display_order, c.created_at || new Date()]
      ).catch(e => console.warn('RDS cls insert:', e.message));
    }
    for (const c of clsToSb) {
      try {
        await sb.from('classes').upsert({
          id: c.id,
          exam_id: c.exam_id,
          class_name: c.class_name,
          display_order: c.display_order,
          created_at: c.created_at
        });
      } catch (e) {
        console.warn('SB cls insert:', e.message);
      }
    }
  }

  // 2. EXAMS
  const { data: sbExams } = await sb.from('exams').select('*');
  const rdsExams = (await pool.query('SELECT * FROM exams')).rows;
  const rdsExamById = new Map(rdsExams.map(e => [e.id, e]));
  const sbExamById = new Map((sbExams || []).map(e => [e.id, e]));
  const examsToRds = (sbExams || []).filter(e => !rdsExamById.has(e.id));
  const examsToSb = rdsExams.filter(e => !sbExamById.has(e.id));
  console.log(`exams: ${examsToRds.length} missing in RDS, ${examsToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const e of examsToRds) {
      await pool.query(
        `INSERT INTO exams (id, exam_code, exam_name, status, seconds_per_question, randomize_questions, results_published, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
        [e.id, e.exam_code, e.exam_name, e.status, e.seconds_per_question, e.randomize_questions || false, e.results_published || false, e.created_at || new Date()]
      ).catch(err => console.warn('RDS exam insert:', err.message));
    }
    for (const e of examsToSb) {
      try {
        await sb.from('exams').upsert({
          id: e.id,
          exam_code: e.exam_code,
          exam_name: e.exam_name,
          status: e.status,
          seconds_per_question: e.seconds_per_question,
          randomize_questions: e.randomize_questions,
          created_at: e.created_at
        });
      } catch (err) {
        console.warn('Supabase exam upsert:', err.message);
      }
    }
  }

  // 3. EXAM CANDIDATES
  const { data: sbCandidates } = await sb.from('exam_candidates').select('*');
  const rdsCandidates = (await pool.query('SELECT * FROM exam_candidates')).rows;
  const rdsCandById = new Map(rdsCandidates.map(c => [c.id, c]));
  const sbCandById = new Map((sbCandidates || []).map(c => [c.id, c]));
  const candToRds = (sbCandidates || []).filter(c => !rdsCandById.has(c.id));
  const candToSb = rdsCandidates.filter(c => !sbCandById.has(c.id));
  console.log(`exam_candidates: ${candToRds.length} missing in RDS, ${candToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const c of candToRds) {
      await pool.query(
        `INSERT INTO exam_candidates (id, registration_id, full_name, student_class, hall_ticket_number, last_verified_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           full_name = EXCLUDED.full_name,
           student_class = EXCLUDED.student_class,
           last_verified_at = EXCLUDED.last_verified_at`,
        [c.id, c.registration_id, c.full_name, c.student_class, c.hall_ticket_number, c.last_verified_at, c.created_at || new Date()]
      ).catch(err => console.warn('RDS candidate insert error:', err.message));
    }
    for (const c of candToSb) {
      try {
        await sb.from('exam_candidates').upsert({
          id: c.id,
          registration_id: c.registration_id,
          full_name: c.full_name,
          student_class: c.student_class,
          hall_ticket_number: c.hall_ticket_number,
          last_verified_at: c.last_verified_at,
          created_at: c.created_at
        });
      } catch (err) {
        console.warn('SB candidate upsert:', err.message);
      }
    }
  }

  // 4. EXAM SESSIONS
  const { data: sbSessions } = await sb.from('exam_sessions').select('*');
  const rdsSessions = (await pool.query('SELECT * FROM exam_sessions')).rows;
  const rdsSessById = new Map(rdsSessions.map(s => [s.id, s]));
  const sbSessById = new Map((sbSessions || []).map(s => [s.id, s]));
  const sessToRds = (sbSessions || []).filter(s => !rdsSessById.has(s.id));
  const sessToSb = rdsSessions.filter(s => !sbSessById.has(s.id));
  console.log(`exam_sessions: ${sessToRds.length} missing in RDS, ${sessToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const s of sessToRds) {
      try {
        await pool.query(
          `INSERT INTO exam_sessions (id, candidate_id, exam_id, class_id, status, started_at, submitted_at, total_score, max_score, proctoring_warning_count, last_activity_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             submitted_at = EXCLUDED.submitted_at,
             total_score = EXCLUDED.total_score,
             last_activity_at = EXCLUDED.last_activity_at`,
          [s.id, s.candidate_id, s.exam_id, s.class_id, s.status, s.started_at, s.submitted_at, s.total_score, s.max_score, s.proctoring_warning_count || 0, s.last_activity_at, s.created_at || new Date()]
        );
      } catch (err) {
        console.warn('RDS session insert error:', err.message);
      }
    }
    for (const s of sessToSb) {
      try {
        await sb.from('exam_sessions').upsert({
          id: s.id,
          candidate_id: s.candidate_id,
          exam_id: s.exam_id,
          class_id: s.class_id,
          status: s.status,
          started_at: s.started_at,
          submitted_at: s.submitted_at,
          total_score: s.total_score,
          max_score: s.max_score,
          proctoring_warning_count: s.proctoring_warning_count,
          last_activity_at: s.last_activity_at,
          created_at: s.created_at
        });
      } catch (err) {
        console.warn('Supabase session upsert:', err.message);
      }
    }
  }

  // 5. STUDENT PRESENCE
  const { data: sbPresence } = await sb.from('student_presence').select('*');
  const rdsPresence = (await pool.query('SELECT * FROM student_presence')).rows;
  const rdsPresById = new Map(rdsPresence.map(p => [p.candidate_id, p]));
  const sbPresById = new Map((sbPresence || []).map(p => [p.candidate_id, p]));
  const presToRds = (sbPresence || []).filter(p => !rdsPresById.has(p.candidate_id));
  const presToSb = rdsPresence.filter(p => !sbPresById.has(p.candidate_id));
  console.log(`student_presence: ${presToRds.length} missing in RDS, ${presToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const p of presToRds) {
      await pool.query(
        `INSERT INTO student_presence (candidate_id, stage, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (candidate_id) DO UPDATE SET
           stage = EXCLUDED.stage,
           updated_at = EXCLUDED.updated_at`,
        [p.candidate_id, p.stage, p.updated_at || new Date()]
      ).catch(e => console.warn('RDS presence insert error:', e.message));
    }
    for (const p of presToSb) {
      try {
        await sb.from('student_presence').upsert({
          candidate_id: p.candidate_id,
          stage: p.stage,
          updated_at: p.updated_at
        });
      } catch (e) {
        console.warn('Supabase presence upsert:', e.message);
      }
    }
  }

  // 6. SYSTEM CHECK SCREENSHOTS (Captured Images)
  const { data: sbScreens } = await sb.from('system_check_screenshots').select('*');
  const rdsScreens = (await pool.query('SELECT * FROM system_check_screenshots')).rows;
  const rdsScreenById = new Map(rdsScreens.map(s => [s.id, s]));
  const sbScreenById = new Map((sbScreens || []).map(s => [s.id, s]));
  const screensToRds = (sbScreens || []).filter(s => !rdsScreenById.has(s.id));
  const screensToSb = rdsScreens.filter(s => !sbScreenById.has(s.id));
  console.log(`system_check_screenshots: ${screensToRds.length} missing in RDS, ${screensToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const s of screensToRds) {
      await pool.query(
        `INSERT INTO system_check_screenshots (id, candidate_id, exam_id, session_id, storage_path, registration_id, hall_ticket_number, captured_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO NOTHING`,
        [s.id, s.candidate_id, s.exam_id, s.session_id, s.storage_path, s.registration_id, s.hall_ticket_number, s.captured_at || new Date(), s.created_at || new Date()]
      ).catch(e => console.warn('RDS screenshot insert error:', e.message));
    }
    for (const s of screensToSb) {
      try {
        await sb.from('system_check_screenshots').upsert({
          id: s.id,
          candidate_id: s.candidate_id,
          exam_id: s.exam_id,
          session_id: s.session_id,
          storage_path: s.storage_path,
          registration_id: s.registration_id,
          hall_ticket_number: s.hall_ticket_number,
          captured_at: s.captured_at,
          created_at: s.created_at
        });
      } catch (e) {
        console.warn('Supabase screenshot upsert:', e.message);
      }
    }
  }

  // 7. EXAM EVENTS (Violations)
  const { data: sbEvents } = await sb.from('exam_events').select('*');
  const rdsEvents = (await pool.query('SELECT * FROM exam_events')).rows;
  const rdsEventById = new Map(rdsEvents.map(e => [e.id, e]));
  const eventsToRds = (sbEvents || []).filter(e => !rdsEventById.has(e.id));
  const eventsToSb = rdsEvents.filter(e => !new Set((sbEvents || []).map(x => x.id)).has(e.id));
  console.log(`exam_events: ${eventsToRds.length} missing in RDS, ${eventsToSb.length} missing in Supabase`);
  if (!dryRun) {
    for (const e of eventsToRds) {
      await pool.query(
        `INSERT INTO exam_events (id, session_id, event_type, event_message, is_violation, metadata, created_at, occurred_at, warning_number, risk_weight, reviewed, reviewed_at, reviewed_by, client_event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO NOTHING`,
        [e.id, e.session_id, e.event_type, e.event_message || null, e.is_violation, JSON.stringify(e.metadata || {}), e.created_at || new Date(), e.occurred_at || e.created_at || new Date(), e.warning_number || null, e.risk_weight || null, e.reviewed || false, e.reviewed_at, e.reviewed_by, e.client_event_id]
      ).catch(err => console.warn('RDS event insert error:', err.message));
    }
    for (const e of eventsToSb) {
      try {
        await sb.from('exam_events').upsert({
          id: e.id,
          session_id: e.session_id,
          event_type: e.event_type,
          event_message: e.event_message,
          is_violation: e.is_violation,
          metadata: e.metadata,
          created_at: e.created_at,
          occurred_at: e.occurred_at,
          warning_number: e.warning_number,
          risk_weight: e.risk_weight,
          reviewed: e.reviewed,
          reviewed_at: e.reviewed_at,
          reviewed_by: e.reviewed_by,
          client_event_id: e.client_event_id
        });
      } catch (err) {
        console.warn('Supabase event upsert:', err.message);
      }
    }
  }

  await pool.end();
  console.log('Sync processing finished successfully.');
}

const isDry = process.argv.includes('--execute') ? false : true;
syncDatabases(isDry).catch(console.error);
