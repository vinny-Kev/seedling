// All environment reading happens here. Invalid configuration stops the process at startup.
try { process.loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

const required = (name) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing required environment variable: ${name}`);
    return value;
};

const nodeEnv = process.env.NODE_ENV?.trim() || 'development';

// NODE_ENV is how the code runs; APP_ENV is which deployment this is. staging and production always run in
// production mode, and production mode can never be labelled development.
const appEnv = (process.env.APP_ENV?.trim() || (nodeEnv === 'production' ? 'production' : 'development')).toLowerCase();
if (!['development', 'staging', 'production'].includes(appEnv)) throw new Error('APP_ENV must be development, staging or production.');
if ((appEnv === 'development') === (nodeEnv === 'production')) throw new Error('APP_ENV=staging or production requires NODE_ENV=production, and the reverse.');

// Each environment names its database. staging reads STAGING_DB only, so it can never fall back to production's.
const databaseVariable = appEnv === 'staging' ? 'STAGING_DB' : 'DATABASE_URL';
const connectionString = required(databaseVariable);
let databaseUrl;
// The parser's own error would print the whole string, password included.
try { databaseUrl = new URL(connectionString); } catch { throw new Error(`${databaseVariable} is not a valid connection URL.`); }
// A ?host= parameter overrides the host in the URL, and PGHOST fills in when neither names one.
const databaseHost = databaseUrl.searchParams.get('host') || databaseUrl.hostname || process.env.PGHOST || 'localhost';
const databaseIsLocal = ['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db'].includes(databaseHost) || databaseHost.startsWith('/');
if (appEnv !== 'development' && databaseIsLocal) throw new Error(`${databaseVariable} points at this machine; ${appEnv} must use a managed database.`);
// In development a database on another machine is shared data, so using it takes a deliberate opt-in.
if (appEnv === 'development' && !databaseIsLocal && process.env.ALLOW_REMOTE_DB !== 'true') {
    throw new Error('The database is not on this machine. Use a local one, or set ALLOW_REMOTE_DB=true for one deliberate command.');
}

const sessionSecret = required('SESSION_SECRET');
if (sessionSecret.length < 32 || sessionSecret.startsWith('replace_with')) {
    throw new Error('SESSION_SECRET must be a random value of at least 32 characters.');
}

const trustProxy = process.env.TRUST_PROXY?.trim() || '0';
if (!/^[0-5]$/.test(trustProxy)) throw new Error('TRUST_PROXY must be the number of reverse proxies in front of the app (0-5).');

export const config = Object.freeze({
    nodeEnv,
    appEnv,
    port: Number(process.env.PORT || 3000),
    host: process.env.HOST || '127.0.0.1',
    database: Object.freeze({ connectionString, max: Number(process.env.DB_POOL_MAX || 10) }),
    sessionSecret,
    allowedOrigins: new Set(required('APP_ORIGINS').split(',').map((origin) => origin.trim()).filter(Boolean)),
    trustProxyHops: Number(trustProxy),
    cookieSecure: nodeEnv === 'production',
});
