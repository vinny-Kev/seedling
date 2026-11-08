import { pool } from '../db/pool.js';
import { logger } from '../util/breadcrumb.js';
import { purgeOldChallenges } from './challengeService.js';

// Daily cleanup of one-time-code rows (auth_challenges), which nothing else ever deletes. Same shape as the
// integration retention worker: runs on boot, then every interval, repeating while batches come back full.
export const runIdentityRetention = async ({ batchSize = 1000 } = {}) => {
    const client = await pool.connect();
    try {
        return await purgeOldChallenges(client, { batchSize });
    } finally { client.release(); }
};

export const startIdentityRetentionWorker = ({ intervalMs = 24 * 60 * 60 * 1000, batchSize = 1000 } = {}) => {
    let running = false;
    let stopped = false;
    const run = async () => {
        if (running) return;
        running = true;
        try {
            let deleted;
            do {
                deleted = await runIdentityRetention({ batchSize });
                if (deleted) logger.info('identity_retention_batch_completed', { challenges: deleted });
            } while (deleted === batchSize && !stopped);
        } catch {
            logger.error('identity_retention_batch_failed');
        } finally { running = false; }
    };
    const timer = setInterval(run, intervalMs);
    timer.unref();
    void run();
    return () => { stopped = true; clearInterval(timer); };
};
