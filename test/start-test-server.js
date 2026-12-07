// Test-only launcher: runs the application with in-memory sessions so the
// suite does not depend on the external Redis instance. Nothing about the
// production entry point (server.js / cluster.js) changes.
process.env.REDIS_URL = '';
process.env.PORT = process.env.PORT || '3210';
require('../server');
