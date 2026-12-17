# Capabilities and limits

IntentPod is an alpha candidate. Code and local verification support the
capabilities below. Real-account pilot results and business outcomes are separate
claims. The reproducible procedure is in [testing](TESTING.md); current run reports
identify exact source build IDs and package checksums.

| Area | Implemented behavior |
|---|---|
| Coordination | Grounded proposals, dependency planning, four revision-bound approvals, staffing, capacity, clarification, sprint mappings and durable standup cadence |
| Delivery | PostgreSQL custody/recovery, stable assignments, bounded Hermes execution, private workers, specialist review, independent acceptance, release records and change invalidation |
| Memory and wiki | Shared space/project compiler, stable topics and aliases, evidence-backed links, compatible fact accumulation, explicit conflict review, revision-bound curation, source withdrawal, durable retry/lease recovery, temporal reads and retention |
| Sources | Documents, DOCX, GitHub PR discussions/incidents, native Google Docs and Notion pages/data-source rows, board context from Huly or a mapped Jira/MCP endpoint, bounded HTTP feeds and GA4 reports |
| Measures | Attention reasons, acceptance/rework/defects, model and outcome costs, billing reconciliation, baselines and operating targets |
| Learning | Independent candidate evaluation, reviewed adoption/reversion and sanitized company promotion with private provenance |
| Surfaces | Guided setup, member portal, CLI, mapped board MCPs, Slack, native Teams/email adapters and optional live meeting gateway |
| Distribution | MIT application source, third-party notices, allowlisted source export, single `intentpod` artifact and gated publishing workflows |

Independent meetings and knowledge installations use local knowledge bases with explicit member
roles. Trackers and repositories belong to development projects. Setup can add or
disable capabilities while preserving retained state; live integrations still require
operator acceptance. The optional foundation git publisher retains its existing
file-based adapter; it shares conservative contradiction checks, while Pod wiki
jobs, graph views and curation use the coordinator and PostgreSQL.

## Configuration boundaries

- Existing projects retain legacy scope policy until deliberately migrated to
  four approvals and private execution.
- Private workers and automatic acceptance require the supervisor, explicit
  policy and operator-owned independent checks. The supervisor's Docker socket is
  trusted host authority. Review never grants release authority.
- Strict monetary execution uses metered API-backed model credentials and
  configured ceilings. Sarah subscription inference does not support that meter.
- Native board assignments/dependencies/sprints require mapped MCP capabilities
  and native user identities. A connected transport is not a verified workflow.
- Sources and native channels require provider credentials/registrations, bounded
  collections and current actor/project authority. Incomplete data fails closed.
- Live meeting audience and interruption checks need the configured provider
  gateway. Confirmed remote speech stop requires the compatible, separately
  licensed Attendee extension; otherwise stop status can remain unknown.
- Find prior work asks the configured coordinator model to choose among evidence the
  member can already read, so paraphrases match. Without a working model it falls back
  to shared words, then to partial matches presented only as possibly related. A
  reason is detected from explicit causal wording in a cited passage. Reuse
  recommendations against a new brief are not implemented yet.
- Company lessons in the knowledge-base spine are written as the concept only.
  The projects that reported a lesson, and their evidence, stay in a record
  inside each project. Lessons are refused if they name a client, person,
  project, product or repository, include a link or address, or copy a run of
  words from the project, and are checked again when served. Nothing derives
  knowledge-base spine lessons automatically yet.
- Delivery projects keep company lessons in the coordinator, because the
  knowledge-base spine runs only with the foundation profile. Changes are
  recorded as private project episodes: decisions Sarah reports with accepted
  work, review corrections, defects after acceptance, problems after release
  that led to accepted follow-up work, and requirements changed after approval.
  The configured model drafts at most two lessons per episode; drafts whose
  outcome is not in the record or that identify the project (including ticket
  numbers, commit hashes and file paths) are refused. A project shares nothing
  until a scope approver turns sharing on from the portal Knowledge page;
  until then its changes are recorded but not drafted. Turning sharing off
  withdraws every lesson the project supports. A project lead publishes, edits
  (checked again) or rejects drafts in the portal, and can withdraw support.
  Lessons are reconciled across projects (provisional, proven, superseded); the
  portal shows this as the number of projects that reported a lesson.
  Before approval, the board suggests one relevant published lesson per eligible
  task using local word matching. A scope approver can add an edited check to
  the proposal. Sarah receives that check on approval. The board shows the
  independent evidence recorded for the current scope and delivered commit.
  Free-form brief drafting and prior-work search do not yet use delivery lessons.
  They remain separate from the knowledge-base spine. Git history, rewrites and
  external tickets are not mined for lessons.
  Live model drafting is covered by recorded-response tests only.
- Claude through an Anthropic API key is covered by recorded-response tests only.
  Live Claude inference for NesterAI and for Sarah through Hermes has not been
  verified in a running installation. Claude subscriptions are not supported.
- Portal chat replies wait for the model in the request (up to two minutes).
  Project updates reach portal chat by polling (every 20 seconds while chat is
  open, every minute elsewhere), only for the project last chosen in chat. There
  are no browser or email push notifications. Portal chat needs a selected
  project, so unlike Telegram it cannot brainstorm a brief before one exists.
- Wiki answers currently select exact retained statements. Model page organization
  and links do not establish factual or business-outcome acceptance. Topic hints
  use bounded relevance candidates; semantic deduplication is not guaranteed.
- The workflow namespace still uses a transactional JSON state document. Large
  corpus throughput and multi-project production load have not been benchmarked.
- Retention purges maintained source memory. Board copies and backups have their
  own retention policies. Production knowledge replacement is an explicit operation.

## Acceptance and release

Local rehearsals cover actual PostgreSQL, Docker setup, private-worker isolation,
pinned Hermes, exported source and package installation. External board/channel/
meeting/model account tests remain an operator-run setup/pilot step. A real
feature, changed requirement and interrupted execution must be demonstrated on
those selected systems before claiming live end-to-end acceptance.

Reduced senior attention, useful memory across two complete projects and product
outcomes still need operating measurements. Human-directed coding assignments
are distinct from work coordinated by NesterAI. The test harness labels its
synthetic delivery evidence accordingly.

The npm package and destination public repository are not published by preparing
source. Publishing requires the reviewed snapshot, verified ownership, trusted
publisher configuration and release authorization; see [distribution](DISTRIBUTION.md).

The optional legacy Huly SDK dependency tree retains one upstream moderate
Tiptap advisory propagated across 39 package findings in the dated audit. The
scoped MCP coordinator avoids that tree. Read [dependency review](DEPENDENCY-REVIEW.md)
and rerun the online audit for a release.

Telegram bots and WhatsApp Business Cloud API adapters support development project updates, issued scope decisions and clarification replies through the normal authorization workflow. Setup provides private credentials, read-only provider checks, member-mapped destinations, Telegram chat-ID discovery and explicit callback registration, and new/existing project channel selection. WhatsApp sends approved body-only templates to individually opted-in recipients; personal accounts, groups and arbitrary mobile-chat knowledge ingestion are not implemented. Authenticated callbacks, durable decision custody, repeated events, revoked membership, group audience changes and uncertain send outcomes have synthetic regression coverage. Real provider account/phone/template approval, public callback delivery and an actual message/reply still require acceptance through the operator’s accounts.

Telegram also supports operator-selected private conversation before an email or
project is linked, bounded public reference HTML inspection, durable versioned
briefs, verified member linking and project selection. Issued human buttons create
proposals and apply the existing exact-revision design/plan/access/go-ahead gates
before explicit Sarah dispatch through Hermes. Clarification questions, confirmed
answers, recorded status, checks and artifact links return to the chat. Setup
requests share only a deliberately confirmed brief title and summary. Private
messages expire after one day and draft briefs after 30 days; independent
acceptance and release remain separate.

Synthetic HTTP/adapter regressions cover the complete draft-to-Hermes-to-question-
and-delivery path, lost proposal/submission responses, forged/stale callbacks,
revoked access, member-session identity and PostgreSQL restart persistence. Local
setup supports guarded ngrok callbacks and a verified private chat. Real external
board/repository access, actual Sarah execution, independent review and release
still require acceptance through the operator's connected accounts. Read-only HTML
inspection is not visual browser inspection.


The shared project workspace includes a built-in board with explicit membership,
role-filtered attention items, agent assignments and blockers, stable task details,
shared member/Telegram/worker-note discussion, execution and review history, reported
checks and exact committed code previews. Jira/Huly remain optional for new projects;
existing external-board authority and synchronization are preserved. Hermes remains
the sole coding runtime. Synthetic regression evidence does not establish a live
provider coding, independent acceptance or release outcome.
