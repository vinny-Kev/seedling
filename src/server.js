import { config } from './config.js';
import { pool } from './db/pool.js';
import { createApp } from './app.js';
import { logger } from './util/breadcrumb.js';

try {
    await pool.query('SELECT 1');
} catch (error) {
    // The driver message can contain host names; the error code is enough to diagnose.
    logger.error('database_connection_failed', { code: error.code ?? 'UNKNOWN' });
    process.exit(1);
}

const server = createApp().listen(config.port, config.host, (error) => {
    if (error) {
        logger.error('server_listen_failed', { code: error.code });
        process.exit(1);
    }
    logger.info('server_listening', { host: config.host, port: config.port, environment: config.nodeEnv });
});

const shutdown = () => {
    server.close(() => pool.end().then(() => process.exit(0)));
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 10_000).unref();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
