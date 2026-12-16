const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');

async function test() {
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  const res = await pool.query("SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'live_proctoring_events'::regclass;");
  console.log('live_proctoring_events constraints:');
  for (const row of res.rows) {
    console.log(row.conname, ':', row.pg_get_constraintdef);
  }

  const res2 = await pool.query("SELECT * FROM live_proctoring_sessions ORDER BY updated_at DESC LIMIT 5;");
  console.log('live_proctoring_sessions count:', res2.rows.length);
  for (const s of res2.rows) {
    console.log('Session:', s.id, 'Candidate:', s.candidate_id, 'Status:', s.connection_status, 'Cam:', s.camera_status, 'Screen:', s.screen_share_status);
  }

  await pool.end();
}
test().catch(console.error);
