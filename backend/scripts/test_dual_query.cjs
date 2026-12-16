const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

async function testDualQuery() {
  const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  // Query Candidates from both
  const [rdsCand, sbCand] = await Promise.all([
    pool.query('SELECT * FROM exam_candidates').then(r => r.rows).catch(() => []),
    sb.from('exam_candidates').select('*').then(r => r.data || []).catch(() => [])
  ]);

  const mergedCand = new Map();
  for (const c of sbCand) {
    mergedCand.set(c.registration_id || c.id, { ...c, _source: 'supabase' });
  }
  for (const c of rdsCand) {
    const key = c.registration_id || c.id;
    if (mergedCand.has(key)) {
      // Merge: RDS updates Supabase
      mergedCand.set(key, { ...mergedCand.get(key), ...c, _source: 'both' });
    } else {
      mergedCand.set(key, { ...c, _source: 'rds' });
    }
  }

  console.log('=== CANDIDATES DUAL MERGE ===');
  console.log(`RDS: ${rdsCand.length}, Supabase: ${sbCand.length}, Unified Total: ${mergedCand.size}`);

  // Query Sessions from both
  const [rdsSess, sbSess] = await Promise.all([
    pool.query('SELECT * FROM exam_sessions').then(r => r.rows).catch(() => []),
    sb.from('exam_sessions').select('*').then(r => r.data || []).catch(() => [])
  ]);

  const mergedSess = new Map();
  for (const s of sbSess) {
    mergedSess.set(s.id, { ...s, _source: 'supabase' });
  }
  for (const s of rdsSess) {
    if (mergedSess.has(s.id)) {
      const existing = mergedSess.get(s.id);
      const isRdsNewer = new Date(s.last_activity_at || s.updated_at || 0) >= new Date(existing.last_activity_at || existing.updated_at || 0);
      mergedSess.set(s.id, isRdsNewer ? { ...existing, ...s, _source: 'both' } : { ...s, ...existing, _source: 'both' });
    } else {
      mergedSess.set(s.id, { ...s, _source: 'rds' });
    }
  }

  console.log('=== SESSIONS DUAL MERGE ===');
  console.log(`RDS: ${rdsSess.length}, Supabase: ${sbSess.length}, Unified Total: ${mergedSess.size}`);
  const submitted = Array.from(mergedSess.values()).filter(s => s.status === 'SUBMITTED');
  const inProgress = Array.from(mergedSess.values()).filter(s => s.status === 'IN_PROGRESS');
  console.log(`Status breakdown -> SUBMITTED: ${submitted.length}, IN_PROGRESS: ${inProgress.length}`);

  // Query Screenshots (Captured Images) from both
  const [rdsScreens, sbScreens] = await Promise.all([
    pool.query('SELECT * FROM system_check_screenshots').then(r => r.rows).catch(() => []),
    sb.from('system_check_screenshots').select('*').then(r => r.data || []).catch(() => [])
  ]);
  const mergedScreens = new Map();
  for (const sc of sbScreens) mergedScreens.set(sc.id, { ...sc, _source: 'supabase' });
  for (const sc of rdsScreens) mergedScreens.set(sc.id, { ...(mergedScreens.get(sc.id) || {}), ...sc, _source: mergedScreens.has(sc.id) ? 'both' : 'rds' });
  console.log('=== CAPTURED IMAGES DUAL MERGE ===');
  console.log(`RDS: ${rdsScreens.length}, Supabase: ${sbScreens.length}, Unified Total: ${mergedScreens.size}`);

  // Query Violations / Events from both
  const [rdsEvents, sbEvents] = await Promise.all([
    pool.query('SELECT * FROM exam_events').then(r => r.rows).catch(() => []),
    sb.from('exam_events').select('*').then(r => r.data || []).catch(() => [])
  ]);
  const mergedEvents = new Map();
  for (const ev of sbEvents) mergedEvents.set(ev.id, { ...ev, _source: 'supabase' });
  for (const ev of rdsEvents) mergedEvents.set(ev.id, { ...(mergedEvents.get(ev.id) || {}), ...ev, _source: mergedEvents.has(ev.id) ? 'both' : 'rds' });
  console.log('=== VIOLATIONS / EVENTS DUAL MERGE ===');
  console.log(`RDS: ${rdsEvents.length}, Supabase: ${sbEvents.length}, Unified Total: ${mergedEvents.size}`);

  // Query Student Presence from both
  const [rdsPres, sbPres] = await Promise.all([
    pool.query('SELECT * FROM student_presence').then(r => r.rows).catch(() => []),
    sb.from('student_presence').select('*').then(r => r.data || []).catch(() => [])
  ]);
  const mergedPres = new Map();
  for (const p of sbPres) mergedPres.set(p.candidate_id, { ...p, _source: 'supabase' });
  for (const p of rdsPres) {
    if (mergedPres.has(p.candidate_id)) {
      const existing = mergedPres.get(p.candidate_id);
      const isRdsNewer = new Date(p.updated_at || 0) >= new Date(existing.updated_at || 0);
      mergedPres.set(p.candidate_id, isRdsNewer ? { ...existing, ...p, _source: 'both' } : { ...p, ...existing, _source: 'both' });
    } else {
      mergedPres.set(p.candidate_id, { ...p, _source: 'rds' });
    }
  }
  console.log('=== LIVE STUDENT PRESENCE DUAL MERGE ===');
  console.log(`RDS: ${rdsPres.length}, Supabase: ${sbPres.length}, Unified Total: ${mergedPres.size}`);

  await pool.end();
}

testDualQuery().catch(console.error);

