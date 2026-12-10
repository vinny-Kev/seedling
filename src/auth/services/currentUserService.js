import { pool } from '../../db/pool.js';

export const findCurrentUserById = async (userId) => {
    const user = (await pool.query('SELECT id, username, email, full_name FROM users WHERE id = $1 AND is_disabled = false', [userId])).rows[0];
    return user ? { id: Number(user.id), username: user.username, email: user.email, fullName: user.full_name } : null;
};
