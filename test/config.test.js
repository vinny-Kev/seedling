// Environment rules. Each case loads src/config.js in a fresh process from an empty directory, so no .env applies.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { after, describe, test } from 'node:test';

const cwd = mkdtempSync(`${tmpdir()}/seedling-config-`);
const configUrl = new URL('../src/config.js', import.meta.url).href;
const local = 'postgresql://u:p@127.0.0.1:5432/db';
const remote = 'postgresql://u:p@db.example.test:5432/db';

const load = (env) => {
    const run = spawnSync(process.execPath, ['-e', `import('${configUrl}').then(({ config }) => console.log(config.appEnv + ' ' + config.database.connectionString))`], {
        cwd, encoding: 'utf8', env: { SESSION_SECRET: 'x'.repeat(40), APP_ORIGINS: 'http://app.test', ...env },
    });
    return { ok: run.status === 0, output: run.stdout.trim(), error: run.stderr };
};

describe('environment rules', () => {
    after(() => rmSync(cwd, { recursive: true, force: true }));

    test('development uses a local database and needs an opt-in for a remote one', () => {
        assert.equal(load({ DATABASE_URL: local }).output, `development ${local}`);
        assert.equal(load({ DATABASE_URL: remote }).ok, false);
        assert.equal(load({ DATABASE_URL: `${local}?host=db.example.test` }).ok, false);
        assert.equal(load({ DATABASE_URL: remote, ALLOW_REMOTE_DB: 'true' }).ok, true);
    });

    test('staging reads STAGING_DB only', () => {
        const staging = { NODE_ENV: 'production', APP_ENV: 'staging' };
        assert.equal(load({ ...staging, DATABASE_URL: remote }).ok, false);
        assert.equal(load({ ...staging, STAGING_DB: remote, DATABASE_URL: local }).output, `staging ${remote}`);
        assert.equal(load({ ...staging, STAGING_DB: local }).ok, false);
    });

    test('production needs its own managed database and production mode', () => {
        assert.equal(load({ NODE_ENV: 'production', DATABASE_URL: remote }).output, `production ${remote}`);
        assert.equal(load({ NODE_ENV: 'production', DATABASE_URL: local }).ok, false);
        assert.equal(load({ NODE_ENV: 'production', APP_ENV: 'development', DATABASE_URL: local }).ok, false);
        assert.equal(load({ APP_ENV: 'production', DATABASE_URL: remote }).ok, false);
    });

    test('a bad connection string is reported without printing it', () => {
        const run = load({ DATABASE_URL: 'not a url s3cretvalue' });
        assert.equal(run.ok, false);
        assert.doesNotMatch(run.error, /s3cretvalue/);
    });
});
