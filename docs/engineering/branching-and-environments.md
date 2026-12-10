# Branching and environments

This is the workflow I use in Bean, carried into Seedling.

## Branches

```mermaid
flowchart LR
    W["working branches<br/>kevin-dev, name/topic"] -- PR --> I[main-staging]
    I -- PR --> M[main]
    I -- PR --> S[staging]
    F["fix/topic"] -- PR --> S
    S -- merge back --> I
```

| Branch | Holds | Changes arrive by |
|---|---|---|
| working branches (`kevin-dev`, `name/topic`, `fix/topic`) | work in progress | commits |
| `main-staging` | integrated work from everyone | pull request |
| `staging` | what the staging environment runs | pull request from `main-staging` or a `fix/` branch |
| `main` | releasable code | pull request from `main-staging` |

A fix that goes straight to `staging` is merged back into `main-staging`, so the next release does not lose it.

The filtered history shows the same flow from Bean: pull requests from `kevin-dev` and collaborator branches into
`main-staging`.

## The merge gate

`.github/workflows/ci.yml` runs on pull requests into, and pushes to, `main`, `main-staging` and `staging`:

| Job | Checks |
|---|---|
| Guardrails | code rules G1-G6 and migration rules M1-M4, on the lines this change adds |
| Secret scan | gitleaks over the commits this change adds |
| Migrations, tests and dependency audit | schema from scratch, the full test suite on PostgreSQL 17, `npm audit` |

**CI is a gate only if branches require it.** `main`, `main-staging` and `staging` are protected: changes arrive by
pull request, all three jobs must pass, force pushes and deletion are blocked, and the rules apply to the owner
too. Review approval is not required, since there is one maintainer. Branches need not be up to date before
merging: promotion by merge commit would otherwise require merging `main` back before every release.

`npm run hooks:install` adds a pre-push hook that runs the guardrails on the commits being pushed.

### Code rules

| ID | Rule |
|---|---|
| G1 | No `SELECT *` or `RETURNING *` |
| G2 | No request-derived value interpolated into SQL |
| G3 | No exception details in a response |
| G4 | No database row passed or spread straight into a response |
| G5 | No `console.*` in application code |
| G6 | Route files do not query the database |

### Migration rules

| ID | Rule |
|---|---|
| M1 | An existing migration is never edited, renamed or deleted |
| M2 | Names are `NNN_snake_case.sql` with an unused number |
| M3 | Destructive SQL needs an annotation with a reason |
| M4 | Every new migration has `db/rollback/NNN_name.down.sql` |

A justified exception is annotated on the line or the line above: `guardrail-allow G1: reason`.

Rollback scripts are run by hand, in reverse order. The migration runner does not run them.

## Environments

`NODE_ENV` says how the code runs. `APP_ENV` says which deployment it is.

| `APP_ENV` | `NODE_ENV` | Database variable | Rule |
|---|---|---|---|
| `development` | `development` or `test` | `DATABASE_URL` | local only, unless `ALLOW_REMOTE_DB=true` |
| `staging` | `production` | `STAGING_DB` | never local, never falls back to `DATABASE_URL` |
| `production` | `production` | `DATABASE_URL` | never local |

A wrong combination stops the process at startup. `test/config.test.js` covers these rules. The point is that
the dangerous mistakes (a laptop writing to shared data, staging reading production's database) need a deliberate
act.

The `ALLOW_REMOTE_DB` guard was added to Bean by Faith Gasmen.

Secrets live in the environment or an untracked `.env`, never in the repository. `.env.example` lists every
variable with no real value. Migrations name their target and need `--confirm-database`.

Seedling has no staging or production deployment. The rules are enforced by configuration, not by infrastructure.
