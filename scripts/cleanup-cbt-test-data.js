// Removes rows left behind by an interrupted end-to-end run.
//   node scripts/cleanup-cbt-test-data.js
require('dotenv').config();
const { getConnection, releaseConnection, dbPool } = require('../config/db');

(async () => {
    const db = await getConnection();

    const [assessments] = await db.query("SELECT id, title FROM assessments WHERE title LIKE 'E2E %'");
    for (const a of assessments) {
        // Remove children first: the schema restricts deleting an assessment
        // while results/answers still reference it.
        await db.query('DELETE FROM assessment_results WHERE assessment_id = ?', [a.id]);
        await db.query(
            `DELETE FROM assessment_answers
             WHERE attempt_id IN (SELECT id FROM assessment_attempts WHERE assessment_id = ?)`,
            [a.id]
        );
        await db.query('DELETE FROM assessment_attempts WHERE assessment_id = ?', [a.id]);
        await db.query('DELETE FROM assessments WHERE id = ?', [a.id]);
        console.log('deleted assessment', a.id, a.title);
    }

    const [students] = await db.query("SELECT id FROM students WHERE email LIKE 'e2e%'");
    for (const s of students) {
        await db.query('DELETE FROM student_scores WHERE student_id = ?', [s.id]);
        await db.query('DELETE FROM parent_students WHERE student_id = ?', [s.id]).catch(() => {});
        await db.query('DELETE FROM students WHERE id = ?', [s.id]);
        console.log('deleted student', s.id);
    }

    const [teachers] = await db.query("SELECT id FROM teachers WHERE email LIKE 'e2e%'");
    for (const t of teachers) {
        await db.query('DELETE FROM teacher_assignments WHERE teacher_id = ?', [t.id]).catch(() => {});
        await db.query('DELETE FROM teachers WHERE id = ?', [t.id]);
        console.log('deleted teacher', t.id);
    }

    const [users] = await db.query("SELECT id FROM users WHERE email LIKE 'e2e%'");
    for (const u of users) {
        await db.query('DELETE FROM users WHERE id = ?', [u.id]);
        console.log('deleted user', u.id);
    }

    for (const t of ['assessments', 'assessment_questions', 'assessment_question_options',
                     'assessment_attempts', 'assessment_answers', 'assessment_results']) {
        const [[r]] = await db.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
        console.log(`${t}: ${r.n}`);
    }

    const [[scores]] = await db.query('SELECT COUNT(*) AS n FROM student_scores');
    console.log(`student_scores: ${scores.n}`);

    const [[studentTotals]] = await db.query(`
        SELECT COUNT(*) AS total, SUM(password IS NOT NULL) AS with_password FROM students
    `);
    console.log(`students: ${studentTotals.total} total, ${studentTotals.with_password || 0} with a password`);

    releaseConnection(db);
    await dbPool.end();
})().catch(e => {
    console.error('FAILED:', e.message);
    process.exit(1);
});
