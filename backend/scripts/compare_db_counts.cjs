const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

async function test() {
  const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  const rdsTables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name;");
  console.log('RDS Tables (' + rdsTables.rows.length + '):', rdsTables.rows.map(r => r.table_name));

  for (const t of rdsTables.rows.map(r => r.table_name)) {
    try {
      const { count, error } = await sb.from(t).select('*', { count: 'exact', head: true });
      const rdsRes = await pool.query(`SELECT count(*) FROM "${t}"`);
      const rCount = rdsRes.rows[0].count;
      console.log(`${t.padEnd(30)} | RDS: ${String(rCount).padStart(6)} | Supabase: ${String(error ? 'ERR: ' + error.message : count).padStart(10)}`);
    } catch (err) {
      console.log(`${t.padEnd(30)} | RDS ERR: ${err.message}`);
    }
  }

  await pool.end();
}
test().catch(console.error);
