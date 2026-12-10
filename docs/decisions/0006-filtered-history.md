# 0006. Filtered history instead of a fork or a fresh start

**Decision.** Rewrite a single branch of Bean with `git-filter-repo` using an explicit file allowlist, then build the
standalone service in new commits.

**Alternatives.** A GitHub fork exposes everything. A single initial commit hides how the code developed. Editing
old commits so they run would invent a history that never happened.

**Consequences.** Early commits are partial and do not run. See the README for what was changed in them.
