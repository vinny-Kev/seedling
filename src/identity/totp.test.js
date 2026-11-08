import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { base32Encode, codeForStep, decryptSecret, encryptSecret, matchStep, newSecret, otpauthUri } from './totp.js';

describe('TOTP (RFC 6238)', () => {
    const rfcSecret = base32Encode(Buffer.from('12345678901234567890'));

    test('matches the RFC 6238 SHA-1 test vector (T=59 -> 94287082, last six digits 287082)', () => {
        assert.equal(codeForStep(rfcSecret, 1), '287082');
        assert.equal(codeForStep(rfcSecret, 37037036), '081804'); // T=1111111109
    });

    test('accepts one step of clock drift either way, nothing further', () => {
        const now = 1_111_111_109_000; // RFC vector time, step 37037036
        assert.equal(matchStep(rfcSecret, '081804', now), 37037036);
        assert.equal(matchStep(rfcSecret, '081804', now + 30_000), 37037036);
        assert.equal(matchStep(rfcSecret, '081804', now - 30_000), 37037036);
        assert.equal(matchStep(rfcSecret, '081804', now + 90_000), null);
        assert.equal(matchStep(rfcSecret, '000000', now), null);
    });

    test('secrets are random base32 and the otpauth URI carries what an authenticator app needs', () => {
        const a = newSecret();
        assert.match(a, /^[A-Z2-7]{32}$/);
        assert.notEqual(a, newSecret());
        const uri = otpauthUri('a+b@example.test', a);
        assert.ok(uri.startsWith('otpauth://totp/Bean%3Aa%2Bb%40example.test?secret='));
        assert.ok(uri.includes('issuer=Bean') && uri.includes('digits=6') && uri.includes('period=30'));
    });

    test('stored secrets are encrypted, round-trip, and tampering is detected', () => {
        const secret = newSecret();
        const stored = encryptSecret(secret);
        assert.ok(!stored.includes(secret));
        assert.equal(decryptSecret(stored), secret);
        assert.notEqual(encryptSecret(secret), stored, 'fresh IV each time');
        const [iv, tag, data] = stored.split('.');
        assert.throws(() => decryptSecret([iv, tag, Buffer.from('x').toString('base64url') + data.slice(1)].join('.')));
    });
});
