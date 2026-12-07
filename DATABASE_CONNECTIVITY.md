# Database connectivity

How the app reaches MySQL/MariaDB, and what to set when the host changes.

## TLS modes

The remote server (Layerbase) presents a publicly trusted certificate. A local
MariaDB install, however, generates its own **self-signed** `MariaDB Server`
certificate — Node rejects it by default with:

```
self-signed certificate; if the root CA is installed locally, try running
Node.js with --use-system-ca
```

`config/db.js` therefore chooses TLS by host:

| `DB_SSL` | Behaviour |
| --- | --- |
| `auto` *(default)* | `localhost` / `127.0.0.1` / `::1` → plain TCP; any other host → TLS with normal verification |
| `true` | always TLS; combine with `DB_SSL_CA_PATH` for a self-signed server |
| `insecure` | TLS without certificate verification (trusted private/remote server) |
| `false` | never TLS |

`DB_SSL_CA_PATH` pins a CA or the server's own certificate:

```ini
DB_SSL=true
DB_SSL_CA_PATH=config/certs/db-server.pem
```

A loopback database never needs this: `auto` connects over plain TCP, which is
why a local install works without touching certificates.

## DNS and connection resilience

`config/db.js` also keeps the app alive through short network/DNS problems:

- successful DNS lookups are cached for 5 minutes (new connections normally
  need no lookup at all);
- if the system resolver fails (`EAI_AGAIN`), the name is resolved through
  `1.1.1.1` / `8.8.8.8` / `9.9.9.9`;
- opening a connection is retried up to 4 times (300/600/1200 ms) for transient
  errors (`EAI_AGAIN`, `ECONNRESET`, `ETIMEDOUT`, `PROTOCOL_CONNECTION_LOST`,
  `ER_CON_COUNT_ERROR`, …);
- a temporary database outage returns **503 + `Retry-After: 5`** with a short
  message instead of a stack trace (`middleware/errorHandler.js`).

## Current configuration

`.env` currently points at the **Layerbase** database:

```ini
DB_HOST=schoolapp-lame-glass.sage.cloud.layerbase.dev
DB_PORT=47273
DB_NAME=schoolapp
```

`DB_SSL` is unset, so `auto` uses verified TLS for this remote host. The CBT
tables (`assessment_*`) and the student password columns
(`students.password`, `students.password_updated_at`) exist there.

The local development block is kept commented in `.env` for quick switching.

## Switching to the local database

Comment the Layerbase block, uncomment the local block and restart. `auto`
selects plain TCP for `localhost`, so no certificate configuration is needed.
On a database created before the student password feature, run once:

```bash
npm run db:student-passwords
```

## Switching back to the remote database

Inverse of the above: uncomment Layerbase, comment local, restart. `auto`
resumes verified TLS; no `DB_SSL` value is needed because the remote
certificate is publicly trusted.

## Health check

```bash
curl http://localhost:3000/health
```

`{"ok":true,"database":"connected", ...}` means the pool, TLS and credentials
are all good. A 503 with `"Database unavailable"` sends the detailed error to
the log only.
