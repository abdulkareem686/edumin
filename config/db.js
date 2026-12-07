
require('dotenv').config();

const mysql = require('mysql2/promise');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { tryApplyScaleIndexes } = require('../utils/scale');

// Vercel and Layerbase connection limits
const isVercel =
    process.env.VERCEL === '1' ||
    process.env.VERCEL === 'true';

const configuredPoolLimit = Number(process.env.DB_POOL_LIMIT);

// Keep each Vercel instance to one MySQL connection.
// This reduces connection usage but does not guarantee the
// total across all Vercel instances stays below Layerbase's limit.
const DB_POOL_LIMIT = isVercel
    ? 1
    : (
        Number.isInteger(configuredPoolLimit) &&
        configuredPoolLimit > 0
            ? configuredPoolLimit
            : 5
    );

const configuredQueueLimit = Number(process.env.DB_QUEUE_LIMIT);

const DB_QUEUE_LIMIT =
    Number.isInteger(configuredQueueLimit) &&
    configuredQueueLimit > 0
        ? configuredQueueLimit
        : (isVercel ? 10 : 200);

// Validate required environment variables
const requiredDbVariables = [
    'DB_HOST',
    'DB_PORT',
    'DB_USER',
    'DB_PASSWORD',
    'DB_NAME'
];

const missingDbVariables = requiredDbVariables.filter(
    key => !process.env[key]
);

if (missingDbVariables.length > 0) {
    throw new Error(
        `Missing database environment variables: ${missingDbVariables.join(', ')}`
    );
}

const dbPort = Number(process.env.DB_PORT);

if (
    !Number.isInteger(dbPort) ||
    dbPort < 1 ||
    dbPort > 65535
) {
    throw new Error(
        'Invalid DB_PORT. Check your database connection details.'
    );
}

// ---------------------------------------------------------------------
// RESILIENT DNS LOOKUP
// ---------------------------------------------------------------------
//
// The database host is remote and the local router's DNS occasionally drops
// lookups (EAI_AGAIN) for a few seconds. Node re-resolves on every new TCP
// connection, so one bad lookup would otherwise fail a request even though the
// database is reachable.
//
//   - successful lookups are cached briefly (5 minutes), so new connections
//     normally need no DNS at all;
//   - when the system resolver fails, the name is retried against public
//     resolvers, which bypasses a misbehaving router.
//
// TLS identity is unaffected: mysql2 still verifies the certificate against
// `host`, because only the TCP connect uses this lookup.

const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_DNS_SERVERS = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];

const dnsCache = new Map();

let fallbackResolver = null;

function getFallbackResolver() {
    if (!fallbackResolver) {
        fallbackResolver = new dns.Resolver({
            timeout: 3000,
            tries: 2
        });
        fallbackResolver.setServers(FALLBACK_DNS_SERVERS);
    }
    return fallbackResolver;
}

function readDnsCache(hostname) {
    const entry = dnsCache.get(hostname);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
        dnsCache.delete(hostname);
        return null;
    }
    return entry;
}

function writeDnsCache(hostname, address, family) {
    dnsCache.set(hostname, {
        address,
        family: family || 4,
        expiresAt: Date.now() + DNS_CACHE_TTL_MS
    });
}

/**
 * dns.lookup-compatible resolver with a cache and a public-resolver fallback.
 * Exported for tests.
 */
function resilientLookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : (options || {});
    const done = typeof options === 'function' ? options : callback;

    const cached = readDnsCache(hostname);
    if (cached) {
        if (opts.all) return done(null, [{ address: cached.address, family: cached.family }]);
        return done(null, cached.address, cached.family);
    }

    dns.lookup(hostname, opts, (err, address, family) => {
        if (!err) {
            if (Array.isArray(address)) {
                if (address[0]) writeDnsCache(hostname, address[0].address, address[0].family);
            } else {
                writeDnsCache(hostname, address, family);
            }
            return done(null, address, family);
        }

        getFallbackResolver().resolve4(hostname, (fallbackErr, addresses) => {
            if (fallbackErr || !addresses || !addresses.length) {
                return done(err);
            }

            writeDnsCache(hostname, addresses[0], 4);

            if (opts.all) {
                return done(null, addresses.map(a => ({ address: a, family: 4 })));
            }
            return done(null, addresses[0], 4);
        });
    });
}

// ---------------------------------------------------------------------
// DATABASE TLS
// ---------------------------------------------------------------------
//
// The remote Layerbase server presents a publicly trusted certificate, while a
// local MariaDB install generates its own self-signed one ("MariaDB Server").
// Certificate expectations therefore depend on where the database lives:
//
//   auto (default)  loopback host -> plain TCP; remote host -> verified TLS
//   true            always TLS (set DB_SSL_CA_PATH for a self-signed server)
//   insecure        TLS without verification (self-signed remote server)
//   false           never TLS
//
// DB_SSL_CA_PATH optionally pins a CA or self-signed server certificate.

function isLoopbackHost(host) {
    const value = String(host || '').toLowerCase();
    return value === 'localhost' ||
        value === '127.0.0.1' ||
        value === '::1' ||
        value === '[::1]';
}

function buildSslConfig(host) {
    const mode = String(process.env.DB_SSL || 'auto').toLowerCase();

    if (['false', 'off', 'disabled', 'none'].includes(mode)) {
        return undefined;
    }

    if (['insecure', 'no-verify'].includes(mode)) {
        return { minVersion: 'TLSv1.2', rejectUnauthorized: false };
    }

    let ca;
    if (process.env.DB_SSL_CA_PATH) {
        try {
            ca = fs.readFileSync(path.resolve(process.env.DB_SSL_CA_PATH));
        } catch (err) {
            console.error(
                `Could not read DB_SSL_CA_PATH (${process.env.DB_SSL_CA_PATH}):`,
                err.message
            );
        }
    }

    // A loopback database is local; its self-signed certificate is not proof
    // of identity. Unless TLS or a pinned CA was explicitly requested, connect
    // without TLS.
    if (mode === 'auto' && isLoopbackHost(host) && !ca) {
        return undefined;
    }

    return ca
        ? { minVersion: 'TLSv1.2', ca }
        : { minVersion: 'TLSv1.2' };
}

const dbSslConfig = buildSslConfig(process.env.DB_HOST);

// Create one reusable pool per running application instance.
const dbPool = mysql.createPool({
    host: process.env.DB_HOST,
    port: dbPort,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,

    ssl: dbSslConfig,

    waitForConnections: true,
    connectionLimit: DB_POOL_LIMIT,
    queueLimit: DB_QUEUE_LIMIT,

    // Keep at most one idle connection on Vercel.
    maxIdle: isVercel
        ? 1
        : Math.min(4, DB_POOL_LIMIT),

    idleTimeout: 60000,

    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,

    connectTimeout: 20000,

    // Use the cached/fallback lookup for the TCP handshake. Only the connect
    // is affected: mysql2 still sets TLS `servername` to `host`.
    stream: options => {
        const config = options.config;

        const socket = net.connect({
            port: config.port,
            host: config.host,
            lookup: resilientLookup
        });

        socket.setNoDelay(true);

        if (config.enableKeepAlive) {
            socket.on('connect', () => {
                socket.setKeepAlive(true, config.keepAliveInitialDelay);
            });
        }

        return socket;
    }
});

// Log pool errors
dbPool.on('error', err => {
    console.error('MySQL pool error:', {
        code: err.code,
        message: err.message
    });
});

// ---------------------------------------------------------------------
// TRANSIENT CONNECTION FAILURES
// ---------------------------------------------------------------------
//
// The database is a remote host, so opening a new TCP connection can fail for
// reasons that have nothing to do with the query: a delayed DNS lookup
// (EAI_AGAIN), a reset socket, a briefly unreachable host. MySQL itself is
// fine a moment later, so acquiring a connection is retried a few times
// before the request is failed.

const TRANSIENT_CONNECTION_CODES = new Set([
    'EAI_AGAIN',            // temporary DNS failure
    'ENOTFOUND',            // DNS lookup produced no address
    'ETIMEDOUT',            // connect timeout
    'ECONNRESET',           // socket reset by peer/network
    'ECONNREFUSED',         // host briefly not accepting connections
    'EPIPE',                // write to a closed socket
    'EHOSTUNREACH',
    'ENETUNREACH',
    'PROTOCOL_CONNECTION_LOST',
    'ER_CON_COUNT_ERROR'    // server is momentarily out of connection slots
]);

function isTransientDbError(err) {
    return Boolean(err && TRANSIENT_CONNECTION_CODES.has(err.code));
}

function sleep(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

const CONNECTION_ATTEMPTS = 4;
const CONNECTION_RETRY_BASE_MS = 300;
const CONNECTION_RETRY_MAX_MS = 1500;

async function acquireConnection() {
    let lastError;

    for (let attempt = 1; attempt <= CONNECTION_ATTEMPTS; attempt += 1) {
        try {
            return await dbPool.getConnection();
        } catch (err) {
            lastError = err;

            if (err.code === 'HANDSHAKE_SSL_ERROR') {
                console.error(
                    'Database TLS handshake failed. If the server uses a self-signed ' +
                    'certificate, set DB_SSL_CA_PATH to its certificate, or DB_SSL=insecure ' +
                    'for a trusted local/private server. Local loopback hosts use plain TCP ' +
                    'by default (DB_SSL=auto).'
                );
            }

            if (!isTransientDbError(err) || attempt === CONNECTION_ATTEMPTS) {
                throw err;
            }

            const delay = Math.min(
                CONNECTION_RETRY_BASE_MS * (2 ** (attempt - 1)),
                CONNECTION_RETRY_MAX_MS
            );

            console.warn(
                `Database connection attempt ${attempt}/${CONNECTION_ATTEMPTS} failed (${err.code}); retrying in ${delay}ms.`
            );

            await sleep(delay);
        }
    }

    throw lastError;
}

// Request-level connection storage
const requestDbStorage = new AsyncLocalStorage();

// Apply indexes only when explicitly enabled.
// Do not run database schema changes automatically on Vercel.
if (
    process.env.APPLY_SCALE_INDEXES_ON_START === 'true' &&
    !isVercel
) {
    tryApplyScaleIndexes(dbPool).catch(err => {
        console.error('Scale index application failed:', err.message);
    });
}

// Release a connection safely
function releaseConnection(connection) {
    if (!connection) return;

    const store = requestDbStorage.getStore();

    if (store) {
        if (store.connections) {
            store.connections.delete(connection);
        }

        if (store.primaryConnection === connection) {
            store.primaryConnection = null;
        }
    }

    try {
        connection.release();
    } catch (err) {
        console.error(
            'Database connection release error:',
            err.message
        );
    }
}

// Get a connection for the current request.
// A released connection is never reused.
async function getConnection() {
    const store = requestDbStorage.getStore();

    if (!store) {
        return acquireConnection();
    }

    if (store.primaryConnection) {
        return store.primaryConnection;
    }

    const connection = await acquireConnection();

    store.primaryConnection = connection;

    if (!store.connections) {
        store.connections = new Set();
    }

    store.connections.add(connection);

    return connection;
}

// Run a callback with a dedicated connection.
async function withConnection(callback) {
    if (typeof callback !== 'function') {
        throw new TypeError(
            'withConnection requires a callback function.'
        );
    }

    const connection = await acquireConnection();

    try {
        return await callback(connection);
    } finally {
        connection.release();
    }
}

// Check whether a column exists
async function tableHasColumn(
    connection,
    tableName,
    columnName
) {
    try {
        const [rows] = await connection.execute(
            `SELECT COUNT(*) AS count
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = ?
             AND COLUMN_NAME = ?`,
            [tableName, columnName]
        );

        return Number(rows[0].count) > 0;

    } catch (err) {
        console.error(
            `Column check failed for ${tableName}.${columnName}:`,
            err.message
        );

        throw err;
    }
}

// Check whether a table exists
async function tableExists(connection, tableName) {
    try {
        const [rows] = await connection.execute(
            `SELECT COUNT(*) AS count
             FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = ?`,
            [tableName]
        );

        return Number(rows[0].count) > 0;

    } catch (err) {
        console.error(
            `Table check failed for ${tableName}:`,
            err.message
        );

        throw err;
    }
}

// Test database connectivity
async function testConnection() {
    let connection;

    try {
        connection = await acquireConnection();

        const [rows] = await connection.query(
            `SELECT
                1 AS connected,
                DATABASE() AS database_name`
        );

        console.log('Database connected successfully.');
        console.log('Database:', rows[0].database_name);

        return rows[0];

    } catch (err) {
        console.error('Database connection failed:', {
            code: err.code,
            message: err.message
        });

        throw err;

    } finally {
        if (connection) {
            connection.release();
        }
    }
}

// Export database utilities
module.exports = {
    dbPool,
    getConnection,
    releaseConnection,
    withConnection,
    requestDbStorage,
    tableHasColumn,
    tableExists,
    testConnection,
    isTransientDbError,
    resilientLookup,
    DB_POOL_LIMIT,
    DB_QUEUE_LIMIT
};
