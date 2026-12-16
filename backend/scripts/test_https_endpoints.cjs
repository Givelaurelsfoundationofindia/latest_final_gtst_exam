const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

async function testPublicHttps() {
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  const adminRes = await pool.query("SELECT id, role FROM admin_users LIMIT 1;");
  await pool.end();
  const admin = adminRes.rows[0];

  const token = jwt.sign(
    { adminId: admin.id, role: admin.role, typ: 'admin' },
    process.env.ADMIN_JWT_SECRET,
    { expiresIn: '1h' }
  );

  const endpoints = [
    '/api/admin/dashboard',
    '/api/admin/candidates?limit=1',
    '/api/admin/sessions?limit=1',
    '/api/admin/system-check-screenshots?limit=1',
    '/api/admin/results?limit=1',
    '/api/admin/proctoring/events?limit=1',
    '/api/live-invigilation/students'
  ];

  console.log('Testing Public HTTPS endpoints via https://13.235.49.247.sslip.io...');
  for (const ep of endpoints) {
    const start = Date.now();
    try {
      const res = await fetch(`https://13.235.49.247.sslip.io${ep}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const duration = Date.now() - start;
      const json = await res.json();
      console.log(`${ep.padEnd(45)} | Status: ${res.status} | Time: ${duration}ms | Success: ${json.success}`);
    } catch (e) {
      console.log(`${ep.padEnd(45)} | FAILED: ${e.message}`);
    }
  }

  // Also test unauthorized access
  const unauthRes = await fetch('https://13.235.49.247.sslip.io/api/admin/dashboard');
  console.log('Unauthorized request check: Status =', unauthRes.status, '(expected 401)');
}

testPublicHttps().catch(console.error);

