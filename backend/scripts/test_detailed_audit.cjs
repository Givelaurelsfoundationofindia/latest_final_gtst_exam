const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

async function check() {
  const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  const cols = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'system_check_screenshots'");
  console.log("system_check_screenshots columns:", cols.rows.map(c => c.column_name).join(', '));

  // Check scores in RDS vs Supabase
  const rdsSess = await pool.query("SELECT id, status, total_score FROM exam_sessions LIMIT 5");
  const ids = rdsSess.rows.map(r => r.id);
  const { data: sbSess } = await sb.from("exam_sessions").select("id, status, total_score").in("id", ids);
  console.log("RDS sample sessions:", rdsSess.rows);
  console.log("SB sample sessions:", sbSess);

  // Screenshots sample verification
  const rdsScreens = await pool.query("SELECT id, candidate_id, storage_path, created_at FROM system_check_screenshots LIMIT 3");
  console.log("=== SAMPLE SCREENSHOTS (RDS) ===");
  for (const sc of rdsScreens.rows) {
    console.log("ID:", sc.id, "storage_path:", sc.storage_path, "Created:", sc.created_at);
    if (sc.storage_path) {
      const { data: fileData, error: fileErr } = await sb.storage.from("screenshots").download(sc.storage_path);
      console.log("  Storage download check:", fileErr ? "ERR: " + fileErr.message : "OK (size: " + fileData?.size + " bytes)");
    }
  }

  await pool.end();
}
check().catch(console.error);
