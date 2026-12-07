// Unit test for the global error handler and the transient-error classifier.
//   node test/error-handler.test.js
const assert = require('assert');
const { isTransientDbError } = require('../config/db');
const handler = require('../middleware/errorHandler');

function mockRes() {
    return {
        headersSent: false,
        statusCode: 0,
        headers: {},
        body: null,
        status(code) { this.statusCode = code; return this; },
        set(name, value) { this.headers[name] = value; return this; },
        json(payload) { this.body = payload; return this; },
        render(view, options) { this.view = view; this.opts = options; return this; }
    };
}

// --- classifier -----------------------------------------------------------
for (const code of ['EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
                    'PROTOCOL_CONNECTION_LOST', 'ER_CON_COUNT_ERROR']) {
    assert.strictEqual(isTransientDbError({ code }), true, code);
}
for (const code of ['ER_DUP_ENTRY', 'ER_BAD_FIELD_ERROR', 'ER_ACCESS_DENIED_ERROR']) {
    assert.strictEqual(isTransientDbError({ code }), false, code);
}
assert.strictEqual(isTransientDbError(undefined), false);

// --- transient database error on a page ----------------------------------
let res = mockRes();
handler(Object.assign(new Error('getaddrinfo EAI_AGAIN db.example'), { code: 'EAI_AGAIN' }),
    { path: '/teacher-dashboard' }, res, () => {});

assert.strictEqual(res.statusCode, 503);
assert.strictEqual(res.opts.message, 'Service Temporarily Unavailable');
assert.strictEqual(res.headers['Retry-After'], '5');
assert.ok(!JSON.stringify(res.opts).includes('EAI_AGAIN'), 'must not leak the host error');

// --- transient database error on a JSON endpoint --------------------------
res = mockRes();
handler({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' },
    { path: '/api/classes/1/subjects' }, res, () => {});

assert.strictEqual(res.statusCode, 503);
assert.strictEqual(res.body.success, false);
assert.ok(!JSON.stringify(res.body).includes('ETIMEDOUT'));

// --- genuine 500 hides internals -----------------------------------------
res = mockRes();
handler(new Error('duplicate key on secret_internal_table'), { path: '/somewhere' }, res, () => {});

assert.strictEqual(res.statusCode, 500);
assert.strictEqual(res.opts.message, 'Something Went Wrong');
assert.ok(!JSON.stringify(res.opts).includes('secret_internal_table'));

// --- 4xx keeps its message ------------------------------------------------
res = mockRes();
handler(Object.assign(new Error('That class does not exist.'), { status: 400 }), { path: '/x' }, res, () => {});

assert.strictEqual(res.statusCode, 400);
assert.strictEqual(res.opts.error.message, 'That class does not exist.');

// --- after headers are sent, delegate ------------------------------------
let delegated = false;
handler(new Error('late failure'), { path: '/' }, { headersSent: true }, () => { delegated = true; });
assert.ok(delegated);

console.log('error handler: all assertions passed');
process.exit(0);
