const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });

const { getDualDatabaseClient } = require('/srv/gtst/app/backend/src/database/DualDatabaseService');

async function test() {
  const dualClient = getDualDatabaseClient();

  console.log('Testing dualClient.from("exam_candidates").select(...)');
  const candRes = await dualClient.from('exam_candidates').select('id, registration_id, full_name', { count: 'exact' });
  console.log('Candidates count:', candRes.count, 'Data length:', candRes.data?.length);

  console.log('Testing dualClient.from("exam_sessions").select(...)');
  const sessRes = await dualClient.from('exam_sessions').select('id, candidate_id, status, total_score', { count: 'exact' });
  console.log('Sessions count:', sessRes.count, 'Data length:', sessRes.data?.length);

  console.log('Testing dualClient.from("system_check_screenshots").select(...)');
  const screenRes = await dualClient.from('system_check_screenshots').select('id, candidate_id, storage_path', { count: 'exact' });
  console.log('Screenshots count:', screenRes.count, 'Data length:', screenRes.data?.length);

  console.log('Testing dualClient.from("student_presence").select(...)');
  const presRes = await dualClient.from('student_presence').select('candidate_id, stage, updated_at', { count: 'exact' });
  console.log('Presence count:', presRes.count, 'Data length:', presRes.data?.length);

  console.log('Testing dualClient.from("exam_events").select(...)');
  const eventRes = await dualClient.from('exam_events').select('id, event_type, is_violation', { count: 'exact' });
  console.log('Events count:', eventRes.count, 'Data length:', eventRes.data?.length);
}

test().catch(console.error);
