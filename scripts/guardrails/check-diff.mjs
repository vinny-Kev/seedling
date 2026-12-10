// Code guardrails G1-G6 (see docs/engineering/branching-and-environments.md). Only lines this change adds to
// application code under src/ are judged, so existing code never blocks a merge but cannot gain new violations.
// Run: node scripts/guardrails/check-diff.mjs [--base origin/main] [--head <commit>]
import { pathToFileURL } from 'node:url';
import { addedLines, readAt, report, resolveRefs } from './git.mjs';

export const RULES = Object.freeze({
    G0: { section: 'docs/engineering/branching-and-environments.md', message: 'guardrail-allow needs a rule ID and a reason, e.g. "guardrail-allow G1: why".' },
    G1: { section: 'docs/engineering/branching-and-environments.md', message: 'SELECT * / RETURNING *: select the columns you need explicitly.' },
    G2: { section: 'docs/engineering/branching-and-environments.md', message: 'Request-derived value interpolated into SQL: pass it as a $n parameter.' },
    G3: { section: 'docs/engineering/branching-and-environments.md', message: 'Exception details in a response: return a fixed message and a stable error code.' },
    G4: { section: 'docs/engineering/branching-and-environments.md', message: 'Raw database rows in a response: map each field explicitly.' },
    G5: { section: 'docs/engineering/branching-and-environments.md', message: 'console.* in application code: use the redacting logger (src/util/breadcrumb.js).' },
    G6: { section: 'docs/engineering/branching-and-environments.md', message: 'Database access in a route file: routes wire middleware and handlers; SQL belongs in services.' },
});

export const isApplicationCode = (path) =>
    /^src\/.+\.m?js$/.test(path) && !/\.test\.m?js$/.test(path) && !/(^|\/)tests?\//.test(path);

const SQL_TEXT = /\bselect\b[\s\S]*\bfrom\b|\binsert\s+into\b|\bupdate\b[\s\S]*\bset\b|\bdelete\s+from\b/i;
const UNTRUSTED = /\breq(uest)?\b|\b(body|query|params|input|payload)\s*(\.|\[|\?\.)(?!\s*length\b)/;
const ANNOTATION = /guardrail-allow\s+([A-Z]\d+(?:\s*,\s*[A-Z]\d+)*)\s*:\s*(\S.{2,})/;
const COMMENT_ONLY = /^\s*(\/\/|\/\*|\*)/;

// Minimal JavaScript scanner: finds template literals (with their ${} expressions) and the argument spans of
// .json(...) / .send(...) calls, skipping strings, comments and regex literals so their contents never confuse it.
// `nested` holds the spans of calls made inside a response call's arguments (e.g. a mapper: res.json(view(row))).
export const scanSource = (source) => {
    const templates = [];
    const calls = [];
    const nested = [];
    const parens = [];
    const n = source.length;
    let i = 0;
    let lastChar = '';
    let lastWord = '';

    const skipString = (quote) => {
        i += 1;
        while (i < n && source[i] !== quote && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
        i += 1;
    };
    const skipRegex = () => {
        i += 1;
        let inClass = false;
        while (i < n && source[i] !== '\n') {
            const c = source[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '[') inClass = true;
            else if (c === ']') inClass = false;
            else if (c === '/' && !inClass) break;
            i += 1;
        }
        i += 1;
        while (i < n && /[a-z]/i.test(source[i])) i += 1;
    };
    const regexAllowed = () => !lastChar || /[(,=:[!&|?{};+\-*%<>~^]/.test(lastChar)
        || /^(return|typeof|case|in|of|delete|void|throw|new|yield|await)$/.test(lastWord);

    const template = () => {
        const start = i;
        const expressions = [];
        let text = '';
        i += 1;
        while (i < n) {
            const c = source[i];
            if (c === '\\') { text += source.slice(i, i + 2); i += 2; continue; }
            if (c === '`') { i += 1; break; }
            if (c === '$' && source[i + 1] === '{') {
                const exprStart = i;
                const placeholder = source[i - 1] === '$';
                i += 2;
                const saved = [lastChar, lastWord];
                [lastChar, lastWord] = ['{', ''];
                code(true);
                [lastChar, lastWord] = saved;
                expressions.push({ start: exprStart, text: source.slice(exprStart + 2, i - 1), placeholder });
                text += ' ? ';
                continue;
            }
            text += c;
            i += 1;
        }
        templates.push({ start, end: i, text, expressions });
    };

    const code = (untilBrace) => {
        let depth = 0;
        while (i < n) {
            const c = source[i];
            const next = source[i + 1];
            if (c === '/' && next === '/') { i = source.indexOf('\n', i); if (i < 0) i = n; continue; }
            if (c === '/' && next === '*') { const end = source.indexOf('*/', i + 2); i = end < 0 ? n : end + 2; continue; }
            if (c === '"' || c === "'") { skipString(c); lastChar = c; lastWord = ''; continue; }
            if (c === '`') { template(); lastChar = '`'; lastWord = ''; continue; }
            if (c === '/' && regexAllowed()) { skipRegex(); lastChar = '/'; lastWord = ''; continue; }
            if (/[A-Za-z_$]/.test(c)) {
                let j = i;
                while (j < n && /[\w$]/.test(source[j])) j += 1;
                lastWord = source.slice(i, j);
                lastChar = source[j - 1];
                i = j;
                continue;
            }
            if (c === '{') depth += 1;
            else if (c === '}') {
                if (untilBrace && depth === 0) { i += 1; return; }
                depth -= 1;
            } else if (c === '(') {
                const response = /\.(json|send)\s*$/.test(source.slice(Math.max(0, i - 16), i));
                const insideResponse = parens.some((open) => open.response);
                parens.push({ start: i, response, nestedCall: !response && insideResponse && /[\w$)\]]\s*$/.test(source.slice(Math.max(0, i - 4), i)) });
            } else if (c === ')') {
                const open = parens.pop();
                if (open?.response) calls.push({ start: open.start, end: i });
                if (open?.nestedCall) nested.push({ start: open.start, end: i });
            }
            if (!/\s/.test(c)) { lastChar = c; lastWord = ''; }
            i += 1;
        }
    };

    code(false);
    return { templates, calls, nested };
};

const lineIndex = (source) => {
    const starts = [0];
    for (let k = 0; k < source.length; k += 1) if (source[k] === '\n') starts.push(k + 1);
    const lineOf = (offset) => {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
        }
        return lo + 1;
    };
    return { lineOf, startOf: (line) => starts[line - 1] };
};

const within = (spans, offset) => spans.some((span) => offset > span.start && offset < span.end);

// Violations in one file. `added` is a Set of 1-based line numbers, or 'all' for a new file.
export const checkSource = (path, source, added = 'all') => {
    const lines = source.split('\n');
    const isAdded = (line) => added === 'all' || added.has(line);
    const text = (line) => lines[line - 1] ?? '';
    const allowed = (line, rule) => [line, line - 1].some((l) => {
        const match = ANNOTATION.exec(text(l));
        return match && match[1].split(/\s*,\s*/).includes(rule);
    });
    const found = new Map();
    const flag = (rule, line) => {
        if (!isAdded(line) || (rule !== 'G0' && COMMENT_ONLY.test(text(line))) || allowed(line, rule)) return;
        found.set(`${rule}:${line}`, { rule, file: path, line, ...RULES[rule] });
    };

    const { lineOf, startOf } = lineIndex(source);
    const { templates, calls, nested } = scanSource(source);
    const callLines = new Set();
    for (const call of calls) for (let l = lineOf(call.start); l <= lineOf(call.end); l += 1) callLines.add(l);
    // A raw-rows value only counts when it sits directly in the response, not inside a mapper call.
    const topLevelRows = (line) => [...text(line).matchAll(/\.rows(\[\s*\d+\s*\])?\s*(?=[,)}\]]|\?\?|\|\||$)/g)]
        .some((match) => { const offset = startOf(line) + match.index; return within(calls, offset) && !within(nested, offset); });

    for (let line = 1; line <= lines.length; line += 1) {
        if (!isAdded(line)) continue;
        const t = text(line);
        if (/guardrail-allow/.test(t) && !ANNOTATION.test(t)) flag('G0', line);
        if (/\b(select|returning)\s+(\w+\.)?\*/i.test(t)) flag('G1', line);
        if (/\bconsole\.(log|info|debug|warn|error|trace|dir)\s*\(/.test(t)) flag('G5', line);
        if (/\/routes\//.test(path) && (/from\s+['"]([^'"]*\/db\/pool(\.js)?|pg)['"]|import\(\s*['"][^'"]*\/db\/pool/.test(t) || /\.query\s*\(/.test(t))) flag('G6', line);
        if (callLines.has(line)) {
            if (/\b(err|error|e|ex|exception|cause)\.(message|stack|detail|hint|where|query|sql)\b/.test(t)) flag('G3', line);
            if (topLevelRows(line)
                || /\.\.\.\s*(\w+\.)*(rows?|result|record|dbRow)\b/.test(t)
                || /\.(json|send)\(\s*(result|row|rows|record)\s*\)/.test(t)) flag('G4', line);
        }
    }
    for (const literal of templates) {
        if (!SQL_TEXT.test(literal.text)) continue;
        for (const expression of literal.expressions) {
            if (!expression.placeholder && UNTRUSTED.test(expression.text)) flag('G2', lineOf(expression.start));
        }
    }
    return [...found.values()].sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
};

export const checkDiff = ({ base, head = null }) => {
    const violations = [];
    for (const [file, added] of addedLines(base, ['src'], head)) {
        if (!isApplicationCode(file)) continue;
        violations.push(...checkSource(file, readAt(head, file), added));
    }
    return violations;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    try {
        const violations = checkDiff(resolveRefs());
        report(violations, { title: 'Code guardrails (G1-G6)' });
        process.exit(violations.length ? 1 : 0);
    } catch (error) {
        console.error(error.message);
        process.exit(2);
    }
}
