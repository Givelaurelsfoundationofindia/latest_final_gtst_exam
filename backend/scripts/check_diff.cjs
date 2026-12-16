const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

async function checkDiff() {
  const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  // 1. Candidates in Supabase vs RDS
  const { data: sbCandidates } = await sb.from('exam_candidates').select('id, registration_id, full_name');
  const rdsCandidatesRes = await pool.query('SELECT id, registration_id, full_name FROM exam_candidates');
  const rdsCandMap = new Map(rdsCandidatesRes.rows.map(c => [c.id, c]));
  const sbCandMap = new Map((sbCandidates || []).map(c => [c.id, c]));

  const inSbOnly = (sbCandidates || []).filter(c => !rdsCandMap.has(c.id));
  const inRdsOnly = rdsCandidatesRes.rows.filter(c => !sbCandMap.has(c.id));
  console.log('Candidates in Supabase only:', inSbOnly.length, inSbOnly.map(c => `${c.registration_id} (${c.full_name})`));
  console.log('Candidates in RDS only:', inRdsOnly.length, inRdsOnly.map(c => `${c.registration_id} (${c.full_name})`));

  // 2. Exam Sessions in Supabase vs RDS
  const { data: sbSessions } = await sb.from('exam_sessions').select('id, candidate_id, status, started_at, submitted_at, total_score');
  const rdsSessionsRes = await pool.query('SELECT id, candidate_id, status, started_at, submitted_at, total_score FROM exam_sessions');
  const rdsSessMap = new Map(rdsSessionsRes.rows.map(s => [s.id, s]));
  const sbSessMap = new Map((sbSessions || []).map(s => [s.id, s]));

  const sessInSbOnly = (sbSessions || []).filter(s => !rdsSessMap.has(s.id));
  const sessInRdsOnly = rdsSessionsRes.rows.filter(s => !sbSessMap.has(s.id));
  console.log('Sessions in Supabase only:', sessInSbOnly.length);
  console.log('Sessions in RDS only:', sessInRdsOnly.length);

  // 3. Screenshots in Supabase vs RDS
  const { data: sbScreenshots } = await sb.from('system_check_screenshots').select('id, candidate_id, created_at');
  const rdsScreenshotsRes = await pool.query('SELECT id, candidate_id, created_at FROM system_check_screenshots');
  const rdsScreensMap = new Map(rdsScreenshotsRes.rows.map(s => [s.id, s]));
  const sbScreensMap = new Map((sbScreenshots || []).map(s => [s.id, s]));
  const screensInSbOnly = (sbScreenshots || []).filter(s => !rdsScreensMap.has(s.id));
  const screensInRdsOnly = rdsScreenshotsRes.rows.filter(s => !sbScreensMap.has(s.id));
  console.log('Screenshots in Supabase only:', screensInSbOnly.length);
  console.log('Screenshots in RDS only:', screensInRdsOnly.length);

  // 4. Student presence in Supabase vs RDS
  const { data: sbPresence } = await sb.from('student_presence').select('candidate_id, stage, updated_at');
  const rdsPresenceRes = await pool.query('SELECT candidate_id, stage, updated_at FROM student_presence');
  console.log('Presence count in Supabase:', sbPresence?.length, 'in RDS:', rdsPresenceRes.rows.length);

  // 5. Violations / Events in Supabase vs RDS
  const { data: sbEvents } = await sb.from('exam_events').select('id, event_type');
  const rdsEventsRes = await pool.query('SELECT id, event_type FROM exam_events');
  console.log('exam_events count in Supabase:', sbEvents?.length, 'in RDS:', rdsEventsRes.rows.length);

  await pool.end();
}
checkDiff().catch(console.error);

