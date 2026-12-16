const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");
const fs = require("fs");

async function investigateQuestions() {
    const rdsPool = new Pool({
        host: process.env.RDS_HOST,
        port: process.env.RDS_PORT || 5432,
        database: process.env.RDS_DATABASE,
        user: process.env.RDS_USER,
        password: process.env.RDS_PASSWORD,
        ssl: { rejectUnauthorized: false }
    });

    const sbClient = createClient(
        process.env.EXAM_SUPABASE_URL,
        process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY
    );

    // 1. Get column names of questions
    const qCols = await rdsPool.query(`
        SELECT column_name, data_type 
        FROM information_schema.columns 
        WHERE table_name = 'questions'
        ORDER BY ordinal_position;
    `);
    console.log("Questions columns in RDS:", qCols.rows.map(c => `${c.column_name} (${c.data_type})`));

    // 2. Fetch all RDS questions with class and subject
    const rdsQRes = await rdsPool.query(`
        SELECT 
            q.id, q.subject_id, q.question_number, q.marks, q.status,
            s.subject_name, s.class_id,
            c.class_name, c.exam_id,
            e.exam_name, e.exam_code
        FROM questions q
        LEFT JOIN subjects s ON s.id = q.subject_id
        LEFT JOIN classes c ON c.id = s.class_id
        LEFT JOIN exams e ON e.id = c.exam_id
        ORDER BY q.subject_id, q.question_number;
    `);
    const rdsQuestions = rdsQRes.rows;
    console.log(`Total RDS Questions: ${rdsQuestions.length}`);

    // 3. Fetch all Supabase questions
    let sbQuestions = [];
    let from = 0;
    while (true) {
        const { data, error } = await sbClient
            .from("questions")
            .select("id, subject_id, question_number, marks, status")
            .range(from, from + 999);
        if (error || !data || data.length === 0) break;
        sbQuestions.push(...data);
        if (data.length < 1000) break;
        from += 1000;
    }
    console.log(`Total Supabase Questions: ${sbQuestions.length}`);

    const sbQMap = new Map(sbQuestions.map(q => [q.id, q]));
    const rdsQMap = new Map(rdsQuestions.map(q => [q.id, q]));

    const missingInSb = rdsQuestions.filter(q => !sbQMap.has(q.id));
    const missingInRds = sbQuestions.filter(q => !rdsQMap.has(q.id));

    console.log(`Missing in Supabase: ${missingInSb.length}`);
    console.log(`Missing in RDS: ${missingInRds.length}`);

    // Group missing in Supabase by Exam / Class / Subject
    const missingGrouped = {};
    for (const q of missingInSb) {
        const examName = q.exam_name || "Unknown Exam";
        const className = q.class_name || "Unknown Class";
        const subjName = q.subject_name || "Unknown Subject";
        const grpKey = `${examName} | Class: ${className} | Subject: ${subjName}`;
        if (!missingGrouped[grpKey]) {
            missingGrouped[grpKey] = {
                examName,
                className,
                subjName,
                examId: q.exam_id,
                classId: q.class_id,
                subjectId: q.subject_id,
                count: 0,
                statuses: {},
                questionNumbers: []
            };
        }
        missingGrouped[grpKey].count++;
        const st = q.status || "UNSPECIFIED";
        missingGrouped[grpKey].statuses[st] = (missingGrouped[grpKey].statuses[st] || 0) + 1;
        missingGrouped[grpKey].questionNumbers.push(q.question_number);
    }

    console.log("\n=================================================================");
    console.log("QUESTION BANK DISCREPANCY BREAKDOWN (Missing in Supabase):");
    console.log("=================================================================");
    for (const [key, item] of Object.entries(missingGrouped)) {
        console.log(`\n• ${key}: ${item.count} questions`);
        console.log(`  Statuses: ${JSON.stringify(item.statuses)}`);
        console.log(`  Question Numbers (${item.questionNumbers.length}): ${item.questionNumbers.slice(0, 10).join(", ")}${item.questionNumbers.length > 10 ? "..." : ""}`);
        console.log(`  Class ID: ${item.classId}, Subject ID: ${item.subjectId}`);
    }

    // Check if the classes or subjects exist in Supabase
    console.log("\nChecking if these Classes / Subjects exist in Supabase:");
    const checkedClasses = new Set();
    const checkedSubjects = new Set();
    for (const item of Object.values(missingGrouped)) {
        if (item.classId && !checkedClasses.has(item.classId)) {
            checkedClasses.add(item.classId);
            const { data: cData } = await sbClient.from("classes").select("id, class_name").eq("id", item.classId).maybeSingle();
            console.log(`  Class '${item.className}' (${item.classId}) in Supabase? ${cData ? "YES" : "NO (MISSING IN SUPABASE)"}`);
        }
        if (item.subjectId && !checkedSubjects.has(item.subjectId)) {
            checkedSubjects.add(item.subjectId);
            const { data: sData } = await sbClient.from("subjects").select("id, subject_name").eq("id", item.subjectId).maybeSingle();
            console.log(`  Subject '${item.subjName}' (${item.subjectId}) in Supabase? ${sData ? "YES" : "NO (MISSING IN SUPABASE)"}`);
        }
    }

    // Also check the 11 questions that exist in Supabase but not in RDS
    console.log("\n=================================================================");
    console.log(`QUESTIONS PRESENT IN SUPABASE ONLY (${missingInRds.length}):`);
    console.log("=================================================================");
    for (const q of missingInRds) {
        console.log(`  SB-only Question: ID=${q.id}, subject_id=${q.subject_id}, number=${q.question_number}, status=${q.status}`);
    }

    fs.writeFileSync("/tmp/question_discrepancy.json", JSON.stringify({
        totalRds: rdsQuestions.length,
        totalSupabase: sbQuestions.length,
        missingInSbCount: missingInSb.length,
        missingInRdsCount: missingInRds.length,
        missingGrouped,
        missingInRds
    }, null, 2));

    await rdsPool.end();
}

investigateQuestions().catch(err => {
    console.error("Investigation failed:", err);
    process.exit(1);
});
