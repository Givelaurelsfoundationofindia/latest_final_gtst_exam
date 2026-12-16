const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { getDualDatabaseClient } = require('/srv/gtst/app/backend/src/database/DualDatabaseService');
async function test() {
  const c = getDualDatabaseClient();
  const res = await c.from('admin_users').select('id, name, email, role, is_active').eq('id', '00e27829-ad5c-4ed9-893e-736bc54812c2').maybeSingle();
  console.log('Result:', JSON.stringify(res, null, 2));
  process.exit(0);
}
test().catch(e => { console.error(e); process.exit(1); });

