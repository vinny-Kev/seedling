import pg from 'pg';
import { config } from '../config.js';
import { logger } from '../util/breadcrumb.js';

const { Pool } = pg;

export const pool = new Pool(config.database);

pool.on('error', () => {
    logger.error('postgres_pool_idle_client_error');
});
