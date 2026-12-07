// Apply sql/cbt_schema.sql to the configured database.
//
// Safe to run repeatedly: every statement is CREATE TABLE IF NOT EXISTS, so an
// existing table is left untouched. Usage:
//   node scripts/apply-cbt-schema.js          (apply)
//   node scripts/apply-cbt-schema.js --check  (report only)
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { getConnection, releaseConnection, dbPool } = require('../config/db');

const CHECK_ONLY = process.argv.includes('--check');

function statementsFrom(sql) {
    return sql
        .split(/\r?\n/)
        .filter(line => !line.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map(s => s.trim())
        .filter(Boolean);
}

(async () => {
    const file = path.join(__dirname, '..', 'sql', 'cbt_schema.sql');
    const statements = statementsFrom(fs.readFileSync(file, 'utf8'));

    const conn = await getConnection();

    if (CHECK_ONLY) {
        const [rows] = await conn.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = DATABASE() AND table_name LIKE 'assessment%'
             ORDER BY table_name`
        );
        console.log('Existing CBT tables:', rows.map(r => r.TABLE_NAME || r.table_name).join(', ') || '(none)');
        releaseConnection(conn);
        await dbPool.end();
        return;
    }

    for (const statement of statements) {
        await conn.query(statement);
    }

    const tables = [
        'assessments', 'assessment_questions', 'assessment_question_options',
        'assessment_attempts', 'assessment_answers', 'assessment_results'
    ];
    for (const table of tables) {
        const [[count]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
        console.log(`OK ${table} (rows: ${count.n})`);
    }

    releaseConnection(conn);
    await dbPool.end();
    console.log('CBT schema applied.');
})().catch(err => {
    console.error('FAILED:', err.message);
    process.exit(1);
});
