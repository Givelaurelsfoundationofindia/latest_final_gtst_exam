const dotenv = require('dotenv');
dotenv.config({ path: '/srv/gtst/app/backend/.env' });
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

async function testScreenshots() {
  const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
  const pool = new Pool({
    host: process.env.RDS_HOST,
    port: process.env.RDS_PORT,
    database: process.env.RDS_DATABASE,
    user: process.env.RDS_USER,
    password: process.env.RDS_PASSWORD,
    ssl: { rejectUnauthorized: false }
  });

  const BUCKET = 'system-check-screenshots';
  const rdsScreens = await pool.query('SELECT id, candidate_id, storage_path, created_at FROM system_check_screenshots LIMIT 3');
  console.log('=== TEST SCREENSHOT DOWNLOAD FROM BUCKET: system-check-screenshots ===');
  for (const sc of rdsScreens.rows) {
    console.log('ID:', sc.id, 'Path:', sc.storage_path);
    const { data: fileData, error: fileErr } = await sb.storage.from(BUCKET).download(sc.storage_path);
    if (fileErr) {
      console.log('  Download error:', fileErr.message);
    } else {
      const buffer = Buffer.from(await fileData.arrayBuffer());
      console.log('  Download OK! Size:', buffer.length, 'bytes. First bytes:', buffer.subarray(0, 4).toString('hex'));
    }
  }

  // Also test a non-existent ID
  const fakeId = '00000000-0000-0000-0000-000000000000';
  const { data: missingRow } = await sb.from('system_check_screenshots').select('storage_path').eq('id', fakeId).maybeSingle();
  console.log('Missing row lookup:', missingRow ? 'Found' : 'Safely handled (null)');

  await pool.end();
}
testScreenshots().catch(console.error);

