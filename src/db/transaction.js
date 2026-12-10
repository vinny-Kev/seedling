import { pool } from './pool.js';

// Every write runs through here. `work` returns { status, body }: a status below 400 commits, anything else
// rolls back, and a thrown error rolls back and reaches the error handler.
export const withTransaction = async (work) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const outcome = await work(client);
        await client.query(outcome.status < 400 ? 'COMMIT' : 'ROLLBACK');
        return outcome;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
};

export const fail = (status, code, message) => ({ status, body: { error: { code, message } } });
export const send = (res, { status, body }) => (body === undefined ? res.status(status).end() : res.status(status).json(body));
