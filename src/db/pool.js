import pg from 'pg';
import { config } from '../config.js';
import { instrumentDatabaseClient, logger } from '../util/breadcrumb.js';

const { Pool } = pg;

export const pool = new Pool(config.database);

// Per-request query counts and timings appear in each request_finish log line.
pool.on('connect', instrumentDatabaseClient);
pool.on('error', () => {
    logger.error('postgres_pool_idle_client_error');
});
