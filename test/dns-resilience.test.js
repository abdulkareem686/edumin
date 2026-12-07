// Verifies the cached DNS lookup and its public-resolver fallback.
//   node test/dns-resilience.test.js
require('dotenv').config();
const assert = require('assert');
const dns = require('dns');
const { resilientLookup } = require('../config/db');

const HOST = process.env.DB_HOST;

function lookup(hostname) {
    return new Promise((resolve, reject) => {
        resilientLookup(hostname, {}, (err, address, family) => {
            if (err) reject(err);
            else resolve({ address, family });
        });
    });
}

(async () => {
    // 1. Normal resolution through the system resolver (then cached).
    const first = await lookup(HOST);
    assert.ok(first.address, 'expected an address for ' + HOST);
    console.log(`system lookup: ${HOST} -> ${first.address} (family ${first.family})`);

    // 2. A cached answer is returned even when DNS is failing.
    const original = dns.lookup;
    dns.lookup = (hostname, options, callback) => {
        process.nextTick(() => callback(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' })));
    };

    try {
        const cached = await lookup(HOST);
        assert.strictEqual(cached.address, first.address);
        console.log('cached lookup while DNS failing: ok');

        // 3. An uncached name still resolves through the public fallback.
        const fallback = await lookup('example.com');
        assert.ok(fallback.address && fallback.family === 4, 'expected fallback address');
        console.log(`public fallback: example.com -> ${fallback.address}`);
    } finally {
        dns.lookup = original;
    }

    console.log('dns resilience: all assertions passed');
    process.exit(0);
})().catch(err => {
    console.error('FAILED:', err.message);
    process.exit(1);
});
