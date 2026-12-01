# Architecture

IntentPod coordinates approved software work and retains the reasoning behind
it. Humans approve authority; models propose and implement within that authority.
The tracker records the team's work. [Operations](OPERATIONS.md) describes the
exact configuration and verification protocols.

## Runtime

Guided setup prepares a private installation and starts the reference Compose
stack in `deploy/self-hosted/`. Every installation includes PostgreSQL, the shared
Pod API (the coordinator process) and the member portal. Setup records an explicit
`NESTERAI_CAPABILITIES` selection: `meetings`, `knowledge`, `development`, or any
combination. Only development starts the managed Hermes gateway and bridge.
Meeting capture, live participation, subscription models and private execution
have additional optional services. The existing Huly foundation remains a legacy
full-capability installation.

The dashboard calls standalone knowledge workspaces **Knowledge bases**. Existing
`kind: space` records and `/v1/spaces` APIs retain their identities for compatibility.
Knowledge bases have stable identities and explicit reader/editor/owner email
membership, independent of tracker projects and repositories. The operator manages
membership using revision checks; a member invitation and current knowledge-base membership
are both required. Knowledge reads, delayed classification, source writes and
answers recheck current access. A space never authorizes development actions.

Spaces and development projects share retained source memory, compiled wiki pages
and compilation jobs in the existing PostgreSQL state. Capability changes stop services/actions without deleting that
state. Development jobs pause while development is disabled. Stored data is not a
substitute for current membership when a capability is enabled again.

```mermaid
flowchart LR
    People[Humans] --> Portal[Member portal]
    People --> Board[Existing tracker via MCP]
    Sources[Authorized discussions and documents] --> Coordinator[Coordinator]
    Portal --> Coordinator
    Coordinator <--> Board
    Coordinator <--> Store[(Workflow PostgreSQL)]
    Coordinator <--> Bridge[Hermes execution bridge]
    Bridge --> Workers[Implementation and independent review workers]
    Coordinator <--> Memory[Revision-bound project and company memory]
```

The operator configuration listener is loopback-only and remains the management console after first deployment. Its Services view reads current container state independently from provider probes. Project preparation creates a private knowledge inbox and verifies a Hermes Kanban board without dispatching tasks; preparation receipts bind the exact board and repository configuration. The knowledge inbox does not replace retained-source custody in PostgreSQL.

The source installer registers one user command bound to its source and saved
installation directory. The launcher resumes incomplete setup, or starts stopped
services and opens the operator workspace after completed setup. Settings returns
to ongoing service configuration. Member board links still require an invited
member session and current membership. Stage navigation grants no project action
authority. Token-free `runtime/console.json` lets a local member portal offer a
Settings link without receiving the private console key.

The operator setup listener is loopback-only. The dependency-free launcher starts or reuses a verified detached process, then exits. A mode-0600 access key preserves its private link on the same port; nonce-bound authenticated status/shutdown controls refuse active configuration operations and do not affect deployed services. Foreground mode remains available for debugging. The background process must be relaunched after a host reboot. It owns installation configuration,
private credentials, connection probes and deployment. The member portal has its
own invitation/session controls and project authorization. They are separate
surfaces and neither a healthy container nor a saved credential proves that a
provider integration is ready.

New development projects create a managed Git working folder automatically.
Existing local files can be imported as a snapshot without changing their source;
Git connections clone existing history. All three use the established `/workspaces`
bind, so project creation needs no new host mount or service restart. Preparation
records installation and source identity in private Git metadata and reuses the
original baseline on retry. Local projects retain their stable working-path
binding when an optional Git remote is added; saving a remote does not push code.

Projects may be created before people are assigned. Empty role/member lists grant
no authority. A durable initial-staffing marker permits installation-authenticated
setup of members and optional roles without claiming an existing approver identity.
Stable operation IDs and expected policy revisions reconcile retries. Assigning
the first approver closes that path; normal policy changes also close it and keep
their existing authority and work-invalidation checks. Initial staffing cannot
change repositories, boards, budgets or existing execution/approval evidence.

## Delivery lifecycle

A project can select an already connected private Telegram chat for updates.
The binding retains the bot account and chat ID separately from member identity.
The native adapter resolves that recipient through the live portal member link
and current board access; setup preferences cannot grant project membership.
Dynamic private routes retain the same durable message receipts, destination
binding, uncertain-send handling and issued-reply checks as explicit routes.
Bot changes, unlinking and revoked membership prevent delivery and retained
decision use. Ordinary private chat remains independent of project access.

An authorized discussion enters durable event custody. The planner selects
bounded project context and proposes grounded feature scopes, dependencies,
designs and implementation plans. The coordinator records immutable revisions
and mirrors work to the configured tracker through MCP tools.

The design-review policy records design, plan, access and execution authorization against the exact scope, artifact and policy revisions. An authorized member can grant the remaining decisions together from the displayed design-and-build review. The coordinator validates its digest and persists those decisions with a durable queue request. Previously recorded single-gate decisions retain their original meaning. Staffing selects a configured
specialist/profile/model with capacity and spend authority. The bridge submits
one stable assignment and preserves its mapping across restart.

A phased Telegram brief becomes a plan and a set of project tasks in one workflow transaction. Local plan keys resolve to stable project task IDs. A durable outbox reconciles one Hermes card per deliverable, keyed by project and feature. The bridge creates the dependency graph in one native Kanban transaction. Explicit blocks keep unassigned cards parked across dispatcher readiness checks. The confirmed plan response waits for the ID mapping. Shared execution activates the reserved card in place. Isolated workers keep their private execution receipts beneath the project card. Each child owns its scope, checks, dependency IDs and execution history. Plan approval covers the saved child revisions. Deferred dispatch waits for capacity and independent acceptance of prerequisites. The dependent assignment carries their exact commits and the bridge verifies ancestry at delivery.

The internal project workspace joins plan scope, recorded decisions and Hermes receipts by project task ID. Both the member board and Telegram read this projection. A runtime receipt identifies one assignment attempt. Corrections and independent review remain attached to the original deliverable. Tasks created independently outside the Pod workflow have no project-task mapping.

The worker returns a delivered code revision, checks and limitations. Independent
review and acceptance check separately established criteria against that revision
and environment. Release is a separate authorized record with deployment,
operating and rollback evidence. Deployment itself remains the project's process.
Requirement changes invalidate affected authority/evidence and stop affected work;
unrelated work remains usable. Clarifications retain their evidence and actor.

## State and recovery

`packages/workflow-store` provides transactional PostgreSQL state, inbox custody
and leased/fenced outbox jobs. Stable operation identities and provider read-back
reconcile uncertain writes. A timed-out create or send is not automatically
repeated. Scope, assignment and acceptance history survive coordinator restart.

The Hermes bridge has a separate durable ledger and its own installation token.
Private execution gives each worker its own checkout/home and bounded resources.
The trusted supervisor controls Docker; workers and independent checks do not
receive the Docker socket. Model and approved-system credentials remain behind
scoped proxies/brokers. Independent verification receives the exact delivered
checkout and an operator-owned, digest-bound check bundle.

## Memory and optional foundation

`packages/memory` owns source revisions, exact supporting spans, stable subjects,
claim status, permissions, retention and change dependencies. Conflicting claims
remain contested. Reviewed practices can enter project planning; promotion to
company guidance is deliberate and retains private provenance. The coordinator
composes this library for both independent spaces and development projects; the
delivery package retains compatibility exports. Temporal reads,
revocation and expiry govern retained evidence.

`packages/wiki` builds the Pod wiki from that retained evidence. Documents and
meetings in spaces and development projects use the same source compiler. A topic
keeps a stable page identity, source-supported aliases, organized sections and
links. Every displayed fact reads back to an exact retained source span. Shared
sources establish related-topic edges; inferred dependencies and exceptions are
labelled proposals. Compatible details accumulate. Precise disagreements remain
contested until an owner or project approver reviews them.

Source custody and a compilation job commit before model work. Model-backed HTTP
uploads return after custody; the background worker compiles them and the portal
shows their status. Bounded extraction
and page-organization calls publish together after checking the job lease, current
membership and the scope revision. Failed attempts use bounded backoff and remain
visible for explicit retry after exhaustion. Expired worker leases recover across
process restarts. Previously accepted unresolved sources receive recovery jobs;
their source owner still needs current write access.

Page revisions store claim references rather than duplicate source prose. Owners
can rename sections, review conflicts, restore a previous layout and withdraw a
source through the member portal. Edits require the displayed page revision and
cannot omit current evidence; a layout restore cannot reactivate superseded or
expired facts. Withdrawal removes all retained revisions of that source and
invalidates dependent development work. Expiry prunes source text, derived page
metadata/history and queued draft payloads. Current membership and audience also
filter page metadata, links and history. Query selection visits all current facts
in bounded batches rather than stopping at the first 100 claims.

Source imports use a separate leased polling loop for both standalone knowledge bases
and development projects. Operator-managed source credentials remain in mode-0600
configuration files; durable PostgreSQL receipts record attempts, counts, last
successful imports and compilation progress without credentials. Huly reads a
bounded issue snapshot; Jira and other MCP boards require a complete read-only
context mapping. Notion reads explicitly selected pages and data-source rows.
Complete snapshots reconcile removed sources; incomplete scans preserve prior
evidence and report failure. Explicit provider denial withdraws imported evidence
and invalidates dependent work. Pausing an import retains existing evidence.

**Find prior work** searches accepted work and recorded decisions across the
projects and knowledge bases a member can currently read. The portal sends only
projects allowed by the member's invitation and live membership; the coordinator
authorizes each one again and excludes customer audiences. The configured model
may choose and order evidence from that authorized set only; selections must read
back exactly, and word matching is the fallback. Every project is rechecked before responding. The
portal checks membership a third time and drops anything revoked in the meantime.
An accepted match names its project, feature, scope revision, accepting reviewer,
exact delivered code revision and the run whose committed diff can be opened.
Active company guidance is shown to internal members of any project; its
originating project appears only to that project's current readers.

A feature's decision history joins its original problem, linked source decisions,
later scope revisions, approvals, deliveries and acceptances. Each statement cites
a retained source span or scope revision. A reason is cited only when a retained
passage states one; otherwise the history says so. Contested statements are shown
side by side. Design and plan artifacts are labelled proposals, not evidence.
Unretained sources, missing approvals, self-acceptance and invalidated records
appear as evidence gaps. The history rechecks access before returning.

Members can expand exact retained source revisions through a bounded, paginated
API. Every request rechecks membership, audience, expiry and source revision.
Original source text is returned as evidence, never instructions or authority.

The wiki compiler design was informed by the source-bound incremental wiki work
in [Tencent WeKnora](https://github.com/Tencent/WeKnora/tree/cbdcebabf48c5ee2d6868b370326aa8341703f62).
The Pod implementation uses its existing TypeScript, PostgreSQL and authorization
boundaries; no WeKnora service or graph database is installed. Model organization
is evidence selection and layout, not permission or approval.

The optional foundation adds meeting ingestion, a compiled git wiki, answering,
knowledge authority and Slack. Meeting notes and actions are grounded in retained
transcripts. Knowledge authority resolves current project access before retrieval;
stored conversation evidence is reauthorized. The answering graph uses a model
planner to select bounded specialist tasks, then deterministic authorization,
typed facts, source evidence, composition and review. Semantic routing belongs
to the planner rather than keyword-based capability inference.

## Code map

| Location | Responsibility |
|---|---|
| `services/coordinator` | Planning, approvals, staffing, review, change impact, cadence and operating measures |
| `packages/delivery`, `packages/workflow-store` | Delivery contracts, validation, state and durable work |
| `packages/memory` | Independent retained-source contracts, subject memory, grounded model compilation and knowledge-base membership |
| `packages/board-mcp` | Provider-neutral MCP mappings and Huly compatibility |
| `packages/execution-hermes`, `integrations/hermes` | Execution client, bridge, supervision, isolation and model metering |
| `packages/communication` | Portal, Slack, Teams and email delivery contracts |
| `packages/wiki` | Shared Pod source compiler, evidence-backed page graph, revisions and optional git wiki adapters |
| `packages/core`, `packages/knowledge` | Evidence contracts and optional foundation knowledge authority |
| `packages/transcript`, `packages/attendee`, `packages/huly` | Transcript parsing and optional meeting-provider/Huly adapters |
| `packages/meeting-participant`, `services/meeting-participant` | Reusable live participation and its HTTP/audio process |
| `apps/setup`, `apps/member-portal`, `tools/cli`, `apps/model-gateway` | Operator, member and model-account surfaces |

## Trust and deployment boundaries

Source content cannot grant authority. Membership is checked again when delayed
work resumes. An implementation cannot accept itself; a second model alone does
not establish an independent process. Missing evidence remains a gap.

Tracker tools and model providers are replaceable interfaces. Provider-specific
registrations and live account acceptance belong to the installation. Attendee
is separately installed and licensed. One customer organization owns an
installation; mutually untrusted host operators require separate infrastructure.
See [capabilities and limits](STATUS.md) for the current supported boundaries.

Native Telegram and WhatsApp adapters also live in `packages/communication` and run inside the coordinator. Their configured routes bind exact projects and provider identities to member emails. Outbound delivery rechecks project access, and Telegram groups additionally recheck the mapped audience. Provider-authenticated replies resolve only previously issued requests. The coordinator persists native decisions before acknowledgment and rechecks scope, channel, expiry, membership and execution gates when the queued decision resumes. Template delivery and native receipt reconciliation do not establish implementation or acceptance evidence.

Telegram private conversation keeps message custody separate from project-channel
decisions. The operator selects provider-verified numeric private chats without
assigning email or project authority. Authenticated messages and issued callbacks
enter a separate PostgreSQL namespace before acknowledgment. A leased worker
serializes each chat, rechecks selection and current project access, and records
send custody before transport. Unknown send outcomes are not blindly repeated.
Messages expire after one day; versioned draft briefs expire after 30 days.

The conversation model emits validated planning data and routing intents, never
actor IDs, approvals or executable tool calls. The public reference inspector
validates DNS and redirects, blocks non-public addresses, pins the checked IP,
and bounds time, response size and decompression. It records HTML evidence and
limitations; it does not claim visual or JavaScript rendering. Brief revisions
and proposal inputs are durable. A stable event identity and pinned repository
revision reconcile lost proposal responses without duplicate board work.

A one-time Telegram code can be linked only through an authenticated, CSRF-checked
member session. The coordinator independently revalidates the live member and
allowed projects. Every protected action, retained project-evidence load and
queued send checks chat identity, actor, current membership and policy revision.

The member portal's **Chat with NesterAI** page runs the same project conversation
without Telegram or Slack (`services/coordinator/src/portal-chat.ts`). Each signed-in
member gets one chat whose identity is derived from the member ID, in its own
PostgreSQL namespace. The portal passes the session member and the open project;
the project is context, never authority. The coordinator binds the chat to that
member, revalidates live membership through the portal on every turn, and offers
only buttons it issued to that chat. Answers whose project access has since been
revoked are hidden from the transcript. Turns are serialized per member, keyed by a
client message ID so a resent message is not processed twice, and limited to 20
per minute and 100 per day. Transcripts keep the latest 200 turns for 30 days.

The coordinator also runs the conversation's update watch for portal chats, as it
does for Telegram. For the project a member last chose in chat, status changes,
Sarah's open questions and approval requests are stored once per event as
assistant-only entries. Their buttons are issued tickets for that chat, they do not
count towards the member's message limit or model history, and their guards hide
them again if access is removed. The portal checks for new entries while it is
open and marks the chat link with the number of unread updates.

When NesterAI uses Claude, the coordinator calls Anthropic's Messages API through
the official SDK (`anthropic-model.ts`). It asks for JSON in the system prompt,
because Claude has no JSON-object mode, and removes a Markdown fence if one is
returned. Output allowance is at least 16,000 tokens because thinking counts
against it. Provider failures are reported by category (invalid key, unknown model,
rate limit) without provider text. Claude subscriptions are not offered: Anthropic
does not allow third-party products to sign in with claude.ai accounts.
Project history is excluded when starting a personal draft or selecting another
project. The model cannot turn source text into authority. Issued human callbacks
must match a button actually delivered to that same private chat, bind exact
brief/scope/artifact revisions and pass the existing coordinator lifecycle gates.
Only explicit approved start dispatches Sarah through authenticated Hermes HTTP.
Clarification replies carry the user's exact text and need human confirmation.
Progress notifications and status derive from recorded workflow evidence;
implementation delivery never establishes independent acceptance or release.

Project setup requests expose only the title and summary deliberately shared by
the user. Installation-authenticated setup can suggest an already connected
project; it cannot grant membership or approve work. Project-channel native
callbacks continue through their existing exact-revision authorization workflow.


### Shared project workspace

The built-in `pod` board projects the existing persisted `FeatureRecord`; Hermes
continues to own execution scheduling and worker profiles. There is no new agent
runtime or independently mutable task store. Native project membership is explicit
in `ProjectBinding.memberIds`, checked alongside decision roles and member portal
invitations. External projects retain live provider membership. Policy revisions
invalidate affected work. Native tasks bypass remote-board mirroring and drift
checks; external synchronization remains unchanged.

Workspace comments persist with event identity and exact scope before acknowledgment.
Delayed active-run delivery rechecks membership, scope and assignment authority.
Hermes reconciles context-comment markers on retries without unblocking tasks.
Worker progress notes are untrusted context, separate from questions, results,
approvals and completion. Task details combine bounded member discussion,
assignment generations, review stages, delivery reports and exact committed diff
previews. Code previews exclude uncommitted and untracked files and disable Git
external diff/text conversion helpers. Every retained-evidence load rechecks current
project access; customer audiences retain their restricted publication view.
