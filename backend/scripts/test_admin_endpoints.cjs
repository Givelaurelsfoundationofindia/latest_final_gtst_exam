const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

async function testAdminApis() {
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  const adminRes = await pool.query("SELECT id, email, role, is_active FROM admin_users LIMIT 1;");
  await pool.end();

  const admin = adminRes.rows[0];
  console.log('Testing with admin:', admin.email, 'id:', admin.id);

  const token = jwt.sign(
    { adminId: admin.id, role: admin.role, typ: 'admin' },
    process.env.ADMIN_JWT_SECRET,
    { expiresIn: '1h' }
  );

  const endpoints = [
    '/api/admin/dashboard',
    '/api/admin/candidates?limit=10',
    '/api/admin/sessions?limit=10',
    '/api/admin/system-check-screenshots?limit=10',
    '/api/admin/results?limit=10',
    '/api/admin/proctoring/events?limit=10',
    '/api/live-invigilation/students'
  ];

  for (const ep of endpoints) {
    try {
      const res = await fetch(`http://127.0.0.1:5000${ep}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      console.log(`=== ${ep} === [Status: ${res.status}]`);
      if (res.status !== 200) {
        console.log('Error:', data);
      } else {
        if (Array.isArray(data)) {
          console.log(`Array length: ${data.length}`, data.slice(0, 1));
        } else if (data && typeof data === 'object') {
          console.log('Keys:', Object.keys(data));
          if (data.candidates) console.log(`candidates: ${data.candidates.length}`);
          if (data.sessions) console.log(`sessions: ${data.sessions.length}`);
          if (data.results) console.log(`results: ${data.results.length}`);
          if (data.screenshots) console.log(`screenshots: ${data.screenshots.length}`);
          if (data.events) console.log(`events: ${data.events.length}`);
          if (data.students) console.log(`students: ${data.students.length}`);
          if (data.summary) console.log('summary:', data.summary);
          if (data.stats) console.log('stats:', data.stats);
        }
      }
    } catch (err) {
      console.log(`=== ${ep} === Failed: ${err.message}`);
    }
  }
}

testAdminApis().catch(console.error);
