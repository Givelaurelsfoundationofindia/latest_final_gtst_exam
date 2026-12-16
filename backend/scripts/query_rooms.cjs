const path = require("path");
require("dotenv").config({ path: "/srv/gtst/app/backend/.env" });
const { getRdsPool } = require("../src/config/rds");

async function check() {
  const pool = getRdsPool();
  const rooms = await pool.query("SELECT * FROM live_proctoring_rooms WHERE id = 'd798079d-aba3-46e0-83a2-101b19994ec0'");
  console.log("Room details:", rooms.rows);
  const allRooms = await pool.query("SELECT id, room_name, exam_id, class_key, slot_key, is_active FROM live_proctoring_rooms ORDER BY created_at DESC LIMIT 10");
  console.log("Recent rooms:", allRooms.rows);
  process.exit(0);
}

check().catch(console.error);

