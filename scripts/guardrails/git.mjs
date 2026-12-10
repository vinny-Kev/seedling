// Git helpers shared by the guardrail checks. Every check compares the working tree (in CI: the checked-out
// commit) with the merge base of the target branch, so only what this change adds is judged. With
// --head <commit> (the pre-push hook) it compares that commit instead, ignoring the working tree.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const option = (argv, name) => {
    const index = argv.indexOf(name);
    if (index < 0) return null;
    if (!argv[index + 1]) throw new Error(`${name} needs a git ref.`);
    return argv[index + 1];
};

// Base: --base <ref>, then GUARDRAIL_BASE, then origin/main. Head: --head <ref>, or null for the working tree.
export const resolveRefs = (argv = process.argv.slice(2)) => {
    const ref = option(argv, '--base') ?? (process.env.GUARDRAIL_BASE || 'origin/main');
    const head = option(argv, '--head');
    try {
        return { base: git(['merge-base', ref, head ?? 'HEAD']).trim(), head };
    } catch {
        throw new Error(`Cannot find a merge base with "${ref}". Fetch it first (CI needs fetch-depth: 0).`);
    }
};

const range = (base, head) => (head ? [base, head] : [base]);
const untracked = (head, pathspec) => (head ? [] : git(['ls-files', '--others', '--exclude-standard', '--', ...pathspec]).split('\n').filter(Boolean));

// File access at the head commit, or in the working tree when there is no head.
export const readAt = (head, path) => (head ? git(['show', `${head}:${path}`]) : readFileSync(path, 'utf8'));
export const existsAt = (head, path) => {
    if (!head) return existsSync(path);
    try { execFileSync('git', ['cat-file', '-e', `${head}:${path}`], { stdio: 'ignore' }); return true; } catch { return false; }
};

// Added line numbers per file between the base commit and the head (or the working tree plus untracked files).
export const addedLines = (base, pathspec, head = null) => {
    const files = new Map();
    let current = null;
    for (const line of git(['diff', '--unified=0', '--no-color', '--no-ext-diff', '--diff-filter=AMR', ...range(base, head), '--', ...pathspec]).split('\n')) {
        if (line.startsWith('+++ ')) {
            current = line === '+++ /dev/null' ? null : line.slice(6);
            if (current && !files.has(current)) files.set(current, new Set());
            continue;
        }
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunk && current) {
            const start = Number(hunk[1]);
            const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
            for (let n = start; n < start + count; n += 1) files.get(current).add(n);
        }
    }
    for (const file of untracked(head, pathspec)) files.set(file, 'all');
    return files;
};

// [{ status: 'A'|'M'|'D'|'R', path, from? }] between the base commit and the head (or the working tree plus untracked files).
export const changedFiles = (base, pathspec, head = null) => {
    const changes = git(['diff', '--name-status', '-M', '--no-color', ...range(base, head), '--', ...pathspec]).split('\n').filter(Boolean).map((line) => {
        const [status, first, second] = line.split('\t');
        return status.startsWith('R') ? { status: 'R', from: first, path: second } : { status: status[0], path: first };
    });
    for (const file of untracked(head, pathspec)) changes.push({ status: 'A', path: file });
    return changes;
};

export const filesAtBase = (base, directory) =>
    git(['ls-tree', '--name-only', `${base}:${directory}`]).split('\n').filter(Boolean);

// GitHub Actions turns these lines into inline annotations on the pull request.
export const report = (violations, { title }) => {
    const inActions = process.env.GITHUB_ACTIONS === 'true';
    for (const v of violations) {
        const where = v.line ? `${v.file}:${v.line}` : v.file;
        console.log(inActions
            ? `::error file=${v.file}${v.line ? `,line=${v.line}` : ''},title=${v.rule}::${v.message} (${v.section})`
            : `${where}  ${v.rule}  ${v.message} (${v.section})`);
    }
    console.log(violations.length
        ? `\n${title}: ${violations.length} violation(s). Fix them, or annotate a justified exception with "guardrail-allow <ID>: <reason>".`
        : `${title}: no violations.`);
};
