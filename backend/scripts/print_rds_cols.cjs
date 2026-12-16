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

  for (const t of ['classes', 'exams', 'exam_candidates', 'exam_sessions', 'student_presence', 'system_check_screenshots', 'exam_events']) {
    const res = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name=$1;`, [t]);
    console.log(`[${t}]:`, res.rows.map(x => x.column_name).join(', '));
  }
  await pool.end();
}
test().catch(console.error);

