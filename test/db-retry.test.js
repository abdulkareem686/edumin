process.env.DB_HOST = 'nonexistent.invalid';
const { getConnection } = require('../config/db');

const startedAt = Date.now();

getConnection()
    .then(connection => {
        console.log('UNEXPECTED: connection succeeded');
        connection.release();
        process.exit(1);
    })
    .catch(err => {
        const elapsed = Date.now() - startedAt;
        console.log(`failed code=${err.code} after ${elapsed}ms`);
        // 300 + 600 + 1200 = 2100ms of backoff across 4 attempts.
        process.exit(elapsed >= 2000 ? 0 : 1);
    });
