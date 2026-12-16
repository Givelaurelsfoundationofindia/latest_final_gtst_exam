const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { getExamSupabaseServiceClient } = require('/srv/gtst/app/backend/src/config/supabase');

async function test() {
  const sb = getExamSupabaseServiceClient();
  const res = await sb.from('admin_users').select('id, name, email, role, is_active').eq('id', '00e27829-ad5c-4ed9-893e-736bc54812c2').maybeSingle();
  console.log('Supabase admin_users res:', res);
  process.exit(0);
}
test().catch(e => { console.error(e); process.exit(1); });

