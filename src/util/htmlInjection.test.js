import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareToPattern, findUnsafeInput, findUnsafeMarkup, PATTERNS } from './validations.js';

test('regex registry: compareToPattern only resolves registered patterns', () => {
    assert.equal(compareToPattern('abc', 'toString'), false, 'prototype keys are not patterns');
    assert.equal(compareToPattern('abc', 'constructor'), false);
    assert.equal(compareToPattern('6f1c2a3b-0000-4000-8000-123456789abc', 'uuid'), true);
    assert.equal(compareToPattern('123456', 'otp_code'), true);
    assert.equal(compareToPattern('12345', 'otp_code'), false);
    assert.equal(compareToPattern('abcd-1234', 'idempotency_key'), true);
    assert.equal(compareToPattern('short', 'idempotency_key'), false);
    assert.equal(compareToPattern('/integrations/12/events', 'integration_events_path'), true);
    assert.equal(compareToPattern('/integrations/0/events', 'integration_events_path'), false);
    assert.equal(compareToPattern('María-José O’Neil', 'full_name'), true);
    assert.equal(compareToPattern('9999.99', 'story_points'), true);
    assert.equal(compareToPattern('10000', 'story_points'), false);
    assert.equal(PATTERNS.bearer_authorization.exec(`Bearer ${'a'.repeat(32)}`)?.[1], 'a'.repeat(32));
    assert.ok(Object.isFrozen(PATTERNS));
});

test('rejects script injection', () => {
    for (const payload of ['<script>alert(1)</script>', '< script src=x>', '</SCRIPT>', '<iframe src="https://evil">',
        '<svg/onload=alert(1)>', '<object data=x>', '<embed src=x>', '<meta http-equiv="refresh">', '<base href="//evil">']) {
        assert.ok(findUnsafeMarkup(payload), payload);
    }
});

test('rejects HTML event-handler and active attributes on any tag', () => {
    for (const payload of ['<img src=x onerror=alert(1)>', '<a href="#" onclick="steal()">x</a>', '<div ONMOUSEOVER = "x">',
        '<p/onfocus=x>', '<b "onpointerover=x">', '<iframe srcdoc="<b>">', '<button formaction=javascript:x>']) {
        assert.ok(findUnsafeMarkup(payload), payload);
    }
});

test('rejects dangerous URL schemes, including whitespace-obfuscated ones', () => {
    for (const payload of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'java\nscript:x',
        'vbscript:msgbox', 'data:text/html;base64,PHNjcmlwdD4=', 'data: image/svg+xml,<svg>']) {
        assert.ok(findUnsafeMarkup(payload), JSON.stringify(payload));
    }
});

test('rejects entity-encoded, percent-encoded and double-encoded payloads', () => {
    for (const payload of ['&lt;script&gt;alert(1)&lt;/script&gt;', '&#60;script&#62;', '&#x3C;iframe src=x&#x3E;',
        '%3Cscript%3Ealert(1)%3C/script%3E', '%253Cscript%253E', 'javascript&colon;alert(1)', '&#106;avascript:alert(1)',
        '&lt;img src=x onerror=alert(1)&gt;', '<!-- comment -->', '<![CDATA[x]]>']) {
        assert.ok(findUnsafeMarkup(payload), payload);
    }
});

test('accepts legitimate business text (false-positive guard)', () => {
    for (const text of ['Acme Coffee Roasters', 'Order #4521 shipped', 'Price < 100 and qty > 5', 'a<b', '5 > 3',
        'Use the <div> wrapper in the header', 'Ratio 3:1, time 10:30', 'Contact: sales@acme.example', 'Tom & Jerry',
        'AT&T', '50% off', '100%', 'R&D budget 2026', 'Note: onboarding = done', 'data: quarterly figures',
        'Discount code SPRING-25', 'https://acme.example/path?q=1&r=2', 'O’Neil said "hello"', '日本語のテキスト', '',
        'He wrote: <b>bold</b> is fine', 'Ingredients: flour, sugar; bake @ 180°C']) {
        assert.equal(findUnsafeMarkup(text), null, text);
    }
});

test('walks nested objects and arrays, checking keys as well as values', () => {
    assert.equal(findUnsafeInput({ name: 'Widget', tags: ['a', 'b'], meta: { notes: ['ok', { deep: 'fine' }] } }), null);
    assert.deepEqual(findUnsafeInput({ meta: { notes: ['ok', { deep: '<script>x</script>' }] } }),
        { path: 'meta.notes[1].deep', reason: 'dangerous_tag' });
    assert.deepEqual(findUnsafeInput([{ title: 'x' }, { title: 'javascript:alert(1)' }]), { path: '[1].title', reason: 'dangerous_url_scheme' });
    assert.equal(findUnsafeInput({ '<img onerror=x>': 'v' }).reason, 'event_handler_attribute');
});

test('defines behavior for every JSON type and rejects unsupported ones', () => {
    for (const safe of [null, undefined, 0, -1.5, true, false, 'text', [], {}]) assert.equal(findUnsafeInput(safe), null, String(safe));
    assert.equal(findUnsafeInput({ when: new Date() }), null, 'objects without enumerable keys pass');
    assert.equal(findUnsafeInput({ big: 10n }).reason, 'unsupported_type');
    assert.equal(findUnsafeInput({ fn: () => 1 }).reason, 'unsupported_type');
    assert.equal(findUnsafeInput({ sym: Symbol('x') }).reason, 'unsupported_type');
});

test('malformed and oversized structures are rejected without recursion blowups', () => {
    let deep = 'x';
    for (let index = 0; index < 100; index += 1) deep = { child: deep };
    assert.equal(findUnsafeInput(deep).reason, 'too_complex');
    assert.equal(findUnsafeInput({ list: Array.from({ length: 20_000 }, () => 1) }).reason, 'too_complex');
    assert.equal(findUnsafeMarkup('%E0%A4%A'), null, 'invalid percent encoding is inspected as-is');
    assert.equal(findUnsafeMarkup('&#99999999;'), null, 'out-of-range entities are left alone');
});

test('credentials and one-time codes are not inspected (they are never rendered)', () => {
    assert.equal(findUnsafeInput({ email: 'a@b.co', password: 'P<script>1!a' }), null);
    assert.equal(findUnsafeInput({ newPassword: 'javascript:Aa1!', currentPassword: '<svg>Aa1!' }), null);
    assert.equal(findUnsafeInput({ token: 'x', code: '123456' }), null);
    assert.ok(findUnsafeInput({ description: 'P<script>1!a' }), 'other fields are still inspected');
});

test('detection stays fast on adversarial input (no catastrophic backtracking)', () => {
    const inputs = [
        `<a${' x'.repeat(50_000)}`,
        '<'.repeat(100_000),
        `${'&#60'.repeat(20_000)}`,
        `java${'\t'.repeat(50_000)}script`,
        `<a ${'o'.repeat(50_000)}n=`,
    ];
    for (const input of inputs) {
        const started = performance.now();
        findUnsafeMarkup(input);
        assert.ok(performance.now() - started < 500, `took too long on input starting ${JSON.stringify(input.slice(0, 12))}`);
    }
});
