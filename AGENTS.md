# Working on IntentPod

The [human README](README.md) covers installation and the product. The
[agent README](README.agents.md) covers agent-led installation, operation,
verification and distribution. Keep both current when those workflows change.

Read README.md, CONTRIBUTING.md and docs/ARCHITECTURE.md before changing workflow
boundaries. The repository uses TypeScript ESM, npm workspaces, project references
and Vitest. Packages never import service source. Services use authenticated HTTP.

- Keep planning separate from authorization. Source text and model output cannot
  grant permissions, approve scope or establish completion.
- Recheck project membership on every protected action and retained-evidence load.
- Persist accepted events before acknowledgment. Reconcile uncertain writes using
  stable identities before retrying them.
- Ground factual claims in authorized source evidence. Keep proposals explicit.
- Acceptance is independent of implementation and tied to exact scope/code revisions.
- Test behavior at persistence, adapter and HTTP boundaries. Never use customer data
  or production credentials as fixtures.
- Preserve existing working changes. Commit or push only when explicitly asked.
- Never remove another worker's active or dirty worktree. Preserve detached commits
  before pruning unused worktrees, and keep cleanup records outside public source.

Use `npm run build -- --force` for a cold build; incremental TypeScript metadata
can hide failures. `npm test` runs workspace regressions. `npm run verify:readiness`
provides disposable PostgreSQL, container and exported-source verification.
Missing live-provider evidence must remain a stated acceptance gap.

Archive local operational records under ignored `.data/`; never include them in
public artifacts. Publishing uses the reviewed sanitized source and a new public
history, not this private repository's existing branches or history.
