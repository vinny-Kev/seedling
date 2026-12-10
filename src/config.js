// All environment reading happens here. Invalid configuration stops the process at startup.
try { process.loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

const required = (name) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing required environment variable: ${name}`);
    return value;
};

const nodeEnv = process.env.NODE_ENV?.trim() || 'development';

const sessionSecret = required('SESSION_SECRET');
if (sessionSecret.length < 32 || sessionSecret.startsWith('replace_with')) {
    throw new Error('SESSION_SECRET must be a random value of at least 32 characters.');
}

const trustProxy = process.env.TRUST_PROXY?.trim() || '0';
if (!/^[0-5]$/.test(trustProxy)) throw new Error('TRUST_PROXY must be the number of reverse proxies in front of the app (0-5).');

export const config = Object.freeze({
    nodeEnv,
    port: Number(process.env.PORT || 3000),
    host: process.env.HOST || '127.0.0.1',
    database: Object.freeze({ connectionString: required('DATABASE_URL'), max: Number(process.env.DB_POOL_MAX || 10) }),
    sessionSecret,
    allowedOrigins: new Set(required('APP_ORIGINS').split(',').map((origin) => origin.trim()).filter(Boolean)),
    trustProxyHops: Number(trustProxy),
    cookieSecure: nodeEnv === 'production',
});
