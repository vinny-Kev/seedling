import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

// RFC 6238 TOTP (SHA-1, 6 digits, 30 s) - the profile every authenticator app, including Microsoft Authenticator, supports.
const STEP_SECONDS = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const base32Encode = (buffer) => {
    let bits = 0; let value = 0; let out = '';
    for (const byte of buffer) {
        value = (value << 8) | byte; bits += 8;
        while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
    return out;
};

export const base32Decode = (text) => {
    let bits = 0; let value = 0; const out = [];
    for (const char of text) {
        value = (value << 5) | ALPHABET.indexOf(char); bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(out);
};

export const newSecret = () => base32Encode(randomBytes(20));

export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SECONDS);

export const codeForStep = (secret, step) => {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest();
    const offset = digest[19] & 15;
    const binary = digest.readUInt32BE(offset) & 0x7fffffff;
    return String(binary % 1_000_000).padStart(6, '0');
};

// Returns the matching time step (within +-1 step of clock drift) or null. Compared in constant time.
export const matchStep = (secret, code, now = Date.now()) => {
    const given = Buffer.from(code);
    let found = null;
    for (const step of [stepAt(now) - 1, stepAt(now), stepAt(now) + 1]) {
        const expected = Buffer.from(codeForStep(secret, step));
        if (given.length === expected.length && timingSafeEqual(given, expected)) found = step;
    }
    return found;
};

export const otpauthUri = (email, secret) =>
    `otpauth://totp/${encodeURIComponent(`Bean:${email}`)}?secret=${secret}&issuer=Bean&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;

// AES-256-GCM; stored as iv.tag.ciphertext (base64url).
export const encryptSecret = (secret) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', config.mfaEncryptionKey, iv);
    const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url')).join('.');
};

export const decryptSecret = (stored) => {
    const [iv, tag, data] = stored.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', config.mfaEncryptionKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
};
