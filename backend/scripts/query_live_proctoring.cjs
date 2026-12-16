const path = require("path");
require("dotenv").config({ path: "/srv/gtst/app/backend/.env" });
const { getRdsPool } = require("../src/config/rds");

async function check() {
  const pool = getRdsPool();
  const cols = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'live_proctoring_sessions' ORDER BY ordinal_position");
  console.log("live_proctoring_sessions columns:", cols.rows);

  const s = await pool.query("SELECT * FROM live_proctoring_sessions ORDER BY created_at DESC LIMIT 5");
  console.log("Recent live_proctoring_sessions:", JSON.stringify(s.rows, null, 2));

  process.exit(0);
}

check().catch(console.error);
