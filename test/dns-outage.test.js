// Simulates the reported failure: the system resolver fails for every name
// (EAI_AGAIN), while the database host is still reachable. The connection must
// succeed through the public-DNS fallback.
//   node test/dns-outage.test.js
require('dotenv').config();
const dns = require('dns');

// Break the system resolver before the pool tries its first connection.
dns.lookup = (hostname, options, callback) => {
    process.nextTick(() =>
        callback(Object.assign(new Error('getaddrinfo EAI_AGAIN ' + hostname), { code: 'EAI_AGAIN' })));
};

const { testConnection, dbPool } = require('../config/db');

testConnection()
    .then(async row => {
        console.log(`connected while system DNS is broken: database=${row.database_name}`);
        await dbPool.end();
        console.log('dns outage: ok');
        process.exit(0);
    })
    .catch(async err => {
        console.error('FAILED:', err.code, err.message);
        try { await dbPool.end(); } catch (_) { /* ignore */ }
        process.exit(1);
    });
