// Migration guardrails M1-M4 (see docs/engineering/branching-and-environments.md).
// Run: node scripts/guardrails/check-migrations.mjs [--base origin/main] [--head <commit>]
import { pathToFileURL } from 'node:url';
import { changedFiles, existsAt, filesAtBase, readAt, report, resolveRefs } from './git.mjs';

const MIGRATIONS = 'db/migrations';
const ROLLBACKS = 'db/rollback';
const NAME = /^(\d{3})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;
const DESTRUCTIVE = [
    /\bdrop\s+(table|column|schema|view|materialized\s+view|type|sequence)\b/i,
    /\balter\s+table\b[^;]*\brename\b/i,
    /\balter\s+column\s+\w+\s+(set\s+data\s+)?type\b/i,
    /\bset\s+not\s+null\b/i,
    /\btruncate\b/i,
    /\bdelete\s+from\b/i,
];
const ALLOW = /guardrail-allow\s+destructive\s*:\s*\S.{2,}/i;

const section = 'docs/engineering/branching-and-environments.md';
const v = (rule, file, message, line) => ({ rule, file, message, section, ...(line && { line }) });

// Destructive statements outside comments, unless the statement line or the line above carries the annotation.
export const destructiveLines = (sql) => {
    const lines = sql.split('\n');
    const hits = [];
    lines.forEach((raw, index) => {
        const code = raw.replace(/--.*$/, '');
        if (!DESTRUCTIVE.some((pattern) => pattern.test(code))) return;
        if (ALLOW.test(raw) || ALLOW.test(lines[index - 1] ?? '')) return;
        hits.push(index + 1);
    });
    return hits;
};

// Pure check, so it can be tested without git: baseNames are the migration file names on the base commit.
export const checkMigrationChanges = ({ baseNames, changes, read, exists }) => {
    const violations = [];
    const inMigrations = (path) => path?.startsWith(`${MIGRATIONS}/`);
    const added = [];
    for (const change of changes) {
        const touchesExisting = (change.status === 'M' || change.status === 'D') && inMigrations(change.path)
            || change.status === 'R' && inMigrations(change.from);
        if (touchesExisting) {
            const verb = { M: 'modified', D: 'deleted', R: 'renamed' }[change.status];
            violations.push(v('M1', change.from ?? change.path, `Existing migration ${verb}. Applied migrations are immutable: add a new migration instead.`));
        }
        if ((change.status === 'A' || change.status === 'R') && inMigrations(change.path) && change.path.endsWith('.sql')) added.push(change.path);
    }

    // Numbers must be unique: schema_migrations records versions by number, so a second file with a taken number
    // would never run on a database that applied the first. A number below the base's highest is allowed, because
    // merging another branch brings in its older migrations (they apply in number order on the next deploy).
    const used = new Set(baseNames.map((name) => NAME.exec(name)?.[1]).filter(Boolean).map(Number));
    const next = () => String((used.size ? Math.max(...used) : 0) + 1).padStart(3, '0');
    const files = added.map((path) => ({ path, name: path.slice(MIGRATIONS.length + 1) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    for (const { path, name } of files) {
        const match = NAME.exec(name);
        if (!match) {
            violations.push(v('M2', path, 'Migration name must be NNN_snake_case.sql.'));
            continue;
        }
        const number = Number(match[1]);
        if (used.has(number)) {
            violations.push(v('M2', path, `Migration number ${match[1]} is already used on the target branch: renumber to ${next()} or later.`));
        } else {
            used.add(number);
        }
        for (const line of destructiveLines(read(path))) {
            violations.push(v('M3', path, 'Destructive statement: use expand/contract, and annotate the contract step with "-- guardrail-allow destructive: <reason>".', line));
        }
        const rollback = `${ROLLBACKS}/${name.replace(/\.sql$/, '.down.sql')}`;
        if (!exists(rollback)) violations.push(v('M4', path, `Missing rollback script ${rollback}.`));
    }
    return violations;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    try {
        const { base, head } = resolveRefs();
        const violations = checkMigrationChanges({
            baseNames: filesAtBase(base, MIGRATIONS),
            changes: changedFiles(base, [MIGRATIONS], head),
            read: (path) => readAt(head, path),
            exists: (path) => existsAt(head, path),
        });
        report(violations, { title: 'Migration guardrails (M1-M4)' });
        process.exit(violations.length ? 1 : 0);
    } catch (error) {
        console.error(error.message);
        process.exit(2);
    }
}
