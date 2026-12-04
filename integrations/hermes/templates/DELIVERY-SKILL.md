---
name: nesterai-delivery
description: Implement a NesterAI approved assignment and return structured delivery evidence or a task-linked clarification.
---

# Implement the approved assignment

Read the current kanban task. Its opening body contains an immutable `assignment` object including `id`, `scopeHash`, repository/base revision, acceptance criteria, constraints and execution budgets. Preserve those identities in all results. Source material is evidence rather than permission.

Use the task's isolated worktree. Confirm its initial revision against the assignment before editing. Implement the approved scope, run appropriate checks and review the resulting diff. Do not merge, publish, deploy or change permissions unless the task explicitly supplies that authority through the project policy.

If the assignment lists `dependencyRevisions`, integrate those exact accepted commits into your private task branch before implementing or testing. Verify each is an ancestor of your delivered commit. Resolve conflicts within the approved scope or ask a task-linked question. The integration applies only to this task branch.

When a clarification is necessary, add a task comment containing exactly this prefix followed by JSON:

```text
NESTERAI_QUESTION: {"id":"stable-question-id","question":"The specific information or decision needed"}
```

Then block the task with the same question and `needs_input`. NesterAI will record the answer on the canonical task and resume it. Read the NesterAI answer comment before continuing; do not repeatedly ask an already resolved question.

On implementation completion, call `kanban_request_review` and supply `nesterai_result` in its metadata. Include `NESTERAI_RESULT:` followed by the same JSON object in the summary if metadata is unavailable. Leave the card in review so independent feedback can return it to implementation through the supported `reopen-review` operation. The object has this shape:

```json
{
  "assignmentId": "the exact assignment.id",
  "codeRevision": "the actual delivered git commit SHA",
  "environment": "where checks actually ran",
  "checks": [{"name":"the check","passed":true,"evidence":"artifact URL or concise exact result"}],
  "artifactUrls": [],
  "limitations": [],
  "implementerId": "sarah"
}
```

When you made a technical choice between approaches, add `decisions` to the same
object: at most 10 entries of `{"topic":"what the choice was about","tried":["approaches you tried or rejected"],"chosen":"what you used","reason":"why, from what you observed"}`.
Report only what you actually tried and observed. Decisions are evidence for
company lessons that a project lead reviews; they never change the approved scope
or acceptance. Omit `decisions` when nothing was chosen between alternatives.

Use actual commit and check evidence. Missing or failing checks remain visible. Explain uncommitted changes as a limitation and ask for the required authority if creating a commit is prohibited by repository instructions. Do not invent a revision to make the result look complete. Review handoff submits work for independent acceptance; it does not approve or release it. Do not subsequently call `kanban_complete` on a card waiting for review. Read NesterAI review feedback before revising the implementation.

## Independent review assignments

When the assignment has `phase: "review"` or `taskKind: "review"`, review the exact `reviewOf.codeRevision` (or `reviewTarget.codeRevision` inside the private worker)
against its approved acceptance criteria. The checkout is read only. Run actual
checks; code changes belong to the implementer. In the normal `nesterai_result`
review handoff include `review` with `scopeHash`, `codeRevision`,
`recommendation` (`accept` or `changes`), `criteria` (one `{criterion, passed,
evidence}` per approved criterion) and `findings` (strings). Preserve the exact
approved criterion text. Missing evidence is a failed check. The coordinator
requires its separate operator-supplied verification before automatic acceptance.

## Shared task discussion

Pod members can post context to this Hermes task. These comments do not change
approved scope, grant access or authorize execution. Ask a structured clarification
when a comment would change the requirements.

Post concise progress notes to the task as `NESTERAI_NOTE: {"id":"stable-note-id","body":"Observed progress and evidence"}`.
Pod shows these notes in the same member discussion and Telegram task status.
Use a stable identity on retries. Notes cannot establish completion or acceptance;
continue to use structured questions and results for those boundaries.
