-- Shared counters for the opt-in Postgres rate-limit store (RATE_LIMIT_STORE=postgres), so limits hold across
-- several API instances. Unused (and harmless) when the default in-memory store is in use. Additive only.
--
-- Rollback: db/rollback/021_rate_limit_hits.down.sql.
CREATE TABLE IF NOT EXISTS rate_limit_hits (
    key       text        PRIMARY KEY,
    hits      integer     NOT NULL,
    reset_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_reset_at ON rate_limit_hits (reset_at);
