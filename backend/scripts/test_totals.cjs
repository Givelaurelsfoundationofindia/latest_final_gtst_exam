const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const jwt = require('jsonwebtoken');

async function testTotals() {
  const token = jwt.sign(
    { adminId: '00e27829-ad5c-4ed9-893e-736bc54812c2', role: 'admin', typ: 'admin' },
    process.env.ADMIN_JWT_SECRET,
    { expiresIn: '1h' }
  );

  const dashRes = await fetch(`http://127.0.0.1:5000/api/admin/dashboard`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const dashData = await dashRes.json();
  console.log('Dashboard data keys:', Object.keys(dashData.dashboard || {}));
  console.log('Dashboard data:', JSON.stringify(dashData.dashboard, null, 2));
}

testTotals().catch(console.error);
