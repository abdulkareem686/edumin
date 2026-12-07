// Adds the student login password columns to the configured database.
// Idempotent: safe to run repeatedly.
//   node scripts/add-student-passwords.js
require('dotenv').config();
const { getConnection, releaseConnection, dbPool } = require('../config/db');

(async () => {
    // Uses the application pool, so the same TLS/DNS rules as the app apply.
    const db = await getConnection();

    const [columns] = await db.query(
        `SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'students'`
    );
    const existing = new Set(columns.map(c => c.name));

    if (!existing.has('password')) {
        await db.query(
            'ALTER TABLE students ADD COLUMN password VARCHAR(255) NULL AFTER email'
        );
        console.log('added students.password');
    } else {
        console.log('students.password already exists');
    }

    if (!existing.has('password_updated_at')) {
        await db.query(
            'ALTER TABLE students ADD COLUMN password_updated_at DATETIME NULL AFTER password'
        );
        console.log('added students.password_updated_at');
    } else {
        console.log('students.password_updated_at already exists');
    }

    const [[counts]] = await db.query(`
        SELECT COUNT(*) AS total,
               SUM(password IS NOT NULL) AS with_password
        FROM students
    `);
    console.log(`students: ${counts.total} total, ${counts.with_password || 0} with a password`);

    releaseConnection(db);
    await dbPool.end();
})().catch(err => {
    console.error('FAILED:', err.message);
    process.exit(1);
});
