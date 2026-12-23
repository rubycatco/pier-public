## Before you upgrade

- Docker Compose now sets the Postgres shared memory limit to 256 MiB. If you need a higher limit, follow “Back up and update Docker” in `docs/self-hosting.md` to keep it. The upgrade recreates the Postgres container and, if enabled, Caddy. It keeps their data volumes.

## Changed

- Docker checks that Pier can reach the database before starting Caddy. The check uses `wget` instead of starting Node every 15 seconds.
- Postgres rolls back a transaction and closes its connection if the client leaves the transaction idle for 30 minutes. This does not limit the time a query can run.
- Caddy compresses API JSON for clients that accept zstd or gzip.
