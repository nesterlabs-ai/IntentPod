# Operations

The coordinator stores source memory, approval gates, staffing, budgets, change
impact, observations and practice history in its workflow PostgreSQL namespace.
Use the member browser for reviews, project knowledge, interventions, iteration
commitments, operating feedback and practice evaluation. Use the operator
browser's Projects page for staffing and policy, and Members for native channel,
source and live meeting settings. Every member mutation binds the signed-in
identity and rechecks board authority. Restart uses the durable project policy;
a stale mounted registry cannot silently restore an old policy.

## Team and execution authority

Existing projects retain their scope-approval behavior until deliberately
migrated. For a V3 project, save a complete binding with a new `policyRevision`,
a specialist team and explicit policy. Changes stop affected work and create a
reconciliation item; review that item before granting fresh approvals.

```json
{
  "team": [
    {"id":"developer-1","role":"developer","profile":"developer-1","provider":"openai","model":"your-configured-model","capacity":1,"enabled":true},
    {"id":"architect-1","role":"architect","profile":"architect-1","provider":"openai","model":"your-configured-model","capacity":1,"enabled":true}
  ],
  "teamPolicy": {
    "approvalMode":"four_gates",
    "maxCostMicros":20000000,
    "assignmentReserveMicros":2000000,
    "autoClarify":true,
    "standupHourUtc":4,
    "customerActorIds":["member:customer@example.com"]
  }
}
```

Costs are integer USD millionths. Capacity limits concurrent unfinished work of
that specialist. A scope's `requiredRole` selects the specialist; the coordinator
binds its registered profile, model and provider into the assignment. Artifact
proposals contain a stable ID, kind (`design` or `plan`), revision, title, content,
authorId, `proposal:true`, dependencies and evidence sources. The planner emits
both artifacts for a four-gate project; missing artifacts block authorization.
Design, plan, repository/action/spend access and go-ahead each bind the reviewed
scope, artifact digest and policy revision. Artifact authors cannot approve their
own artifact. Acceptance and release remain separate authorized actions.

For automation, use the complete reviewed project JSON:

```sh
nesterai project configure --id PROJECT --actor member:owner@example.com --file reviewed-project.json
nesterai api GET '/v1/projects/PROJECT/view?actorId=member:owner@example.com'
nesterai api GET '/v1/features/FEATURE/gates?actorId=member:owner@example.com'
```

The CLI saves the successful policy back to the private installation registry.
The worker bridge and member portal use the running durable registry. Operators
should back up that PostgreSQL namespace along with installation configuration.

## Model authentication

Setup shows NesterAI first and shares its configuration with Sarah by default. Expand Sarah’s folded row with **Use separate configuration** for independent settings. OpenAI supports API keys and the official ChatGPT plan authorization flow. Claude uses Anthropic API keys; Sarah continues to run through Hermes. See [self-hosting](SELF-HOSTING.md) for connection, account selection and credential storage. The private subscription gateway supports text and function tools, uses separate service credentials, rotates OAuth tokens under a cross-process lock, and accepts inference only after a completed response with usage.

Sarah subscription mode cannot run with `NESTERAI_MODEL_PROXY_ENFORCED=true`: OpenAI’s plan endpoint does not support the maximum-output-token ceiling needed by this meter. Deployment and Hermes startup refuse this combination. Use API keys for strict per-request monetary budgets and isolated worker execution. NesterAI subscription authentication remains independently available. There is no billing fallback.

## Metered model execution

Enable `NESTERAI_MODEL_PROXY_ENFORCED=true`, configure the upstream provider
credential in setup, and supply `NESTERAI_MODEL_PROXY_PROVIDERS` as single-line
JSON. The example below names a model; configure rate **ceilings** appropriate to
the actual provider/model before authorizing spend.

```json
{"openai":{"baseUrl":"https://your-provider.example/v1","keyEnv":"OPENAI_API_KEY","models":{"your-configured-model":{"inputMicrosPerToken":5,"outputMicrosPerToken":15,"maxOutputTokens":4096}}}}
```

The gateway and bridge run as separate containers. The bridge holds upstream
credentials and the durable SQLite request ledger. Each assignment gets only a
model-bound, budget-bound proxy token in its own Hermes profile. Requests reserve
a conservative text-token upper bound before contacting the upstream. Unknown
outcomes retain their reservation and cannot be blindly retried. Definite
responses use provider token counts at the configured ceilings. Audio, image,
web-search billing and multiple completions are refused by this text meter.
The text meter measures configured upper-bound spend. Provider invoices are
reconciled separately through the operating imports described below.
A handoff or confirmed cancellation seals the token; authorized correction can
reopen its remaining allowance. In-flight requests are conservatively charged
when sealing. Project reservations prevent concurrent assignments overspending
the project allocation. A reported breach stays in the audit record and stops
execution rather than disappearing in a rolled-back transaction.

Use a fresh, installation-owned Hermes home for enforced mode. Legacy `.env` and
`auth.json` credential stores cause startup to refuse enforcement. Do not give
workers unrelated provider credentials or expose the Docker socket. Legacy shared execution retains worktrees and role profiles. For a private
filesystem, network and credential boundary, enable container execution below.
The trusted supervisor and host remain part of the installation trust boundary;
separate hosts are appropriate where operators themselves are mutually untrusted.
A legacy shared worker remains trusted with its shared installation; use private
execution for every untrusted worker in a strict installation.

## Sources, memory and change

Manual source upload uses the member browser or `POST /v1/memory/sources` with
`eventId`, `actorId`, a `SourceDocument`, and optional exact-span `claims`.
A source records ID, project, revision, kind, title, text, owner, capture/event
time, audience and optional HTTPS URL and retention deadline. Claims read back
exactly from the named revision and UTF-16 offsets. Explicit stable subject keys
allow the same business rule to accumulate across different source types. The
deterministic fallback uses headings; model-grounded wiki compilation reuses
existing subject paths. Disagreements remain contested, and explicit supersession
requires an approver. Code descriptions are historical references. Older events
arriving late cannot roll back current revisions. Temporal reads use `at`.
Expired memory text and derived claims are removed by the coordinator cadence;
revision tombstones prevent replay extending retention. External provider copies,
existing board comments and database backups follow their own retention policy.

A newer source revision automatically reopens dependent work, artifacts,
approvals and verification. `POST /v1/changes` also accepts changed source,
subject, artifact or feature IDs for deliberate changes outside ingestion.
Affected dependents are traversed transitively. Unaffected work stays usable.
Use the member reconciliation form to record the review at the current scope;
then review fresh gates. Unknown context remains a human clarification.
Automatic clarification is opt-in, requires a unique current authorized claim,
and records `nesterai:knowledge` with the exact evidence and delegating policy.

For guided imports, open **Integrations → Notion**, **Project boards → Board
knowledge imports**, **Google**, **Git repositories**, or **Source imports**.
Select an existing destination and a member authorized to add knowledge there.
Saving an import schedules it without redeploying. **Refresh status** shows the
last attempt, last successful import, discovered/retained sources and separate
wiki compilation counts. **Sync now** queues an immediate retry; incomplete scans
remain failed rather than claiming complete coverage. A connection test alone
does not establish that knowledge was imported.

Notion uses your own read-content integration token. Share the exact selected
pages with that connection. Page links/IDs select those pages; data-source IDs
select their current rows. Child pages, comments and attachments are excluded
unless a child page is explicitly selected. Unsupported or truncated markdown
fails visibly. For database access use the API's data-source ID, which can differ
from the enclosing database ID.

Huly imports issue titles, descriptions and captured workflow states. Jira and
other MCP boards use the selected project's connection and require the optional
`listContext` operation with scoped ID, revision and text results. That mapping
defines which documents, issues and comments are included. Missing mappings are
reported as a setup gap. Full or incomplete scans never establish approvals.

Source settings are stored privately under the coordinator's persistent data
volume. Blank credentials in an edit preserve the saved value. Pausing stops
future reads and retains existing knowledge. Successful complete snapshots
withdraw missing sources; explicit provider denial withdraws imported evidence.
Transient failures preserve prior evidence with failed/stale status. Restoration
uses a new import generation, while withdrawn revisions remain tombstoned.
Deletion/access changes are detected on the next successful sync or explicit
provider denial; imported sources are deliberately shared with the destination's
members rather than reproducing each provider's complete per-page ACL model.
Slack/Teams/email delivery connections do not import historical conversations.
Meeting transcripts and document uploads show compilation status in the portal.

Members use **Read surrounding source** on a wiki claim or **Retained sources**
to inspect original text and continue through longer documents. Each fetch checks
current project access, audience, retention and exact source revision. Stale
pointers require a refresh. The internal authenticated API is
`GET /v1/projects/:id/sources/:sourceKey?actorId=...&offset=0&length=6000&version=...`;
the member proxy supplies the actor from its session. Maximum length is 16,000
UTF-16 units; returned offsets and the version bind subsequent reads.

For file-managed polling, mount a private JSON file into the coordinator and set
`COORDINATOR_SOURCES_FILE` to its container path. It is an array of connections:

```json
[{"id":"invoice-pr","projectId":"PROJECT","actorId":"member:owner@example.com","kind":"github_pr","repository":"org/repo","pullRequest":123,"token":"CONFIGURE_PRIVATELY","audience":"project","retentionDays":90,"pollIntervalSeconds":300}]
```

An `http` connector instead specifies `endpoint` and optional private `headers`.
It accepts `{sources:[{id,projectId,kind,title,text,owner,occurredAt,url?}]}` from
an explicitly configured HTTPS endpoint. Supported kinds are document, incident,
feedback, analytics, operation and verification. Incomplete pagination and foreign
project rows fail closed. GitHub ingestion captures PR rationale, issue comments,
reviews and inline discussion with bounded pagination. Polling, event deduplication,
source revisions and restart are durable; source content grants no authority.

DOCX uploads in Slack now read the archive's actual `word/document.xml`, with
bounded decompression, archive/CRC checks and no filesystem extraction. Legacy
binary `.doc` requires conversion. Browser transcript upload supports plain text and DOCX. Extracted text is shown
for review and is submitted only when the member sends it; extraction alone does
not ingest a source or trigger planning.

## Knowledge rebuild and promotion

New wiki evidence merges into stable subjects and preserves dated accounts and
source links. Conflicting accounts are not admitted as declarative facts by the
answering service. First updates to a legacy subject archive its previous bytes
under `.legacy` outside the factual index. Same-day meetings get distinct IDs.
Old production articles require an explicit rebuild from retained transcripts:

```sh
node scripts/recompile-knowledge.mjs build --help
```

Use the script's actual arguments described by its usage output. Build into a
disjoint empty shadow tree, inspect it and record its digest. Explicit promotion
checks every reviewed file, retains the original as a backup and journals the
rename. The recovery command handles interruption without silently replacing a
reviewed digest. No production corpus is rebuilt by installation or this work.

## Outcomes and learning

An approved scope can declare `outcomeTargets` containing ID, metric, unit,
baseline, target, increase/decrease direction and minimumSamples. Operating
observations at `POST /v1/outcome-observations` name that released scope and code
revision, target, completed sample window, samples, value and evidence. A reviewer
independent of the implementation records `met`, `missed` or `insufficient`.
Acceptance of specified behavior does not imply a business effect was achieved.

Delivery metrics include first-pass/overall acceptance, defects, elapsed delivery,
rework, attention reasons, memory-resolved questions, model spend and product
observations. Record infrastructure, independent verification and human monetary
costs at `POST /v1/costs`; total cost per accepted outcome includes those entries.
Missing costs remain missing evidence. Take baseline snapshots in the member
browser and compare via `/v1/projects/PROJECT/metrics?actorId=...`.

Feedback on released work creates a source-linked, unapproved investigation.
Daily cadence creates lesson candidates and standups with durable delivery IDs.
Candidates are proposals until an independent reviewer records baseline,
candidate, metric, environment, evidence and pass/fail. An authorized independent
person can adopt a passing candidate, replace an adopted practice or revert it.
Adopted practices enter planning context; replacement/reversion preserves history.
Company promotion requires a separate independent release-authorized review,
sanitized guidance and an explicit customer-material removal attestation. Public
company guidance contains no private source quotes or links; provenance remains
in the originating project. Reversion also withdraws derived company guidance.

## Slack meeting confirmations

For the optional Slack meeting-confirmation path, `INTERNAL_EMAIL_DOMAINS` is a
comma-separated list of the installing organization's email domains. Only those
domains are eligible for organizer/attendee direct messages. With no configured
domain, confirmation uses the approved fallback channel. Domain matching never
grants project membership or approval authority. The optional direct Huly
foundation requires explicit `HULY_URL` and `HULY_WORKSPACE`; it has no default
connection to a Nesterlabs installation.

## Native Teams and email

Set `TEAMS_TENANT_ID`, `TEAMS_APP_ID`, `TEAMS_APP_SECRET` and
`TEAMS_NATIVE_ROUTES`, for example:

```json
{"teams:PROJECT":{"projectId":"PROJECT","serviceUrl":"https://smba.trafficmanager.net/REGION/","conversationId":"VERIFIED_CONVERSATION","teamId":"VERIFIED_TEAM"}}
```

Use that channel ID in the project binding. Configure the Bot Connector inbound
endpoint `/webhooks/teams` at the coordinator's HTTPS origin. Incoming activities
require Microsoft JWT signature, issuer, application audience, endorsement,
expiry, service URL, tenant/team/conversation and directory identity verification.
Buttons bind a persisted issued interaction; missing four-gate approvals cannot
be bypassed by a native scope button. Review individual artifacts in the member
browser. See [Microsoft Connector authentication](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0).

Email uses `EMAIL_TENANT_ID`, `EMAIL_APP_ID`, `EMAIL_APP_SECRET`,
`EMAIL_DECISION_SECRET`, `EMAIL_SUBSCRIPTION_ID`, `EMAIL_SUBSCRIPTION_SECRET`
(Graph client state) and `EMAIL_NATIVE_ROUTES`:

```json
{"email:PROJECT":{"projectId":"PROJECT","mailbox":"bot@example.com","recipient":"owner@example.com","actorId":"member:owner@example.com"}}
```

The adapter uses one explicit mailbox. Configure the Graph subscription callback
`/webhooks/email`; registration validates its challenge. Replies require both the
issued recipient/scope/expiry-bound private token and an authoritative mailbox
lookup. The first text line must be exactly `APPROVE`, `REJECT` or `ANSWER text`;
quoted approval wording never overrides a negative reply. Notification custody
is durable before acknowledgment. Send requests use a durable draft identity;
uncertain provider outcomes are reconciled, not resent blindly. Cross-process
journal locks fail closed. After a crash, stop workers, reconcile the provider
message/draft, and only then remove its stale `.lock` before restarting.
Graph submission acceptance is not proof of inbox delivery.

## Live meetings and customers

Enable `LIVE_MEETING_ENABLED`, set `DEEPGRAM_API_KEY`, separate
`LIVE_MEETING_STREAM_SECRET` and `LIVE_MEETING_CONTROL_TOKEN`, and choose
`LIVE_MEETING_OUTPUT=chat` or `speech`. Configure `LIVE_MEETING_BINDINGS`:

```json
{"bindings":[{"meetingId":"meeting-1","botId":"attendee-bot-id","projectId":"PROJECT","workspaceId":"WORKSPACE","channelId":"CHANNEL","botParticipantId":"bot-participant-id","invited":true}],"identities":{"provider-stable-user-id":{"slackUserId":"verified-internal-id","email":"member@example.com"}}}
```

Identities are operator-verified stable provider IDs, never display-name guesses.
Explicit `meetingId:participantUUID` mappings can cover a participant without a
stable provider user ID. The current complete Attendee join/leave event stream
and current project membership authorize the audience on each turn and throughout
speech output. Audience changes interrupt output on the next one-second check;
this is bounded polling, not instantaneous provider notification. Unknown guests,
partial scans, revoked membership and unknown speaker identity stop disclosure.

Setup writes the binding file into runtime configuration and adds the optional
`participation` Compose profile. Route the live audio service's port 3520 over TLS
for Attendee and keep control port 3521 private. Generate a short-lived signed URL
with exported `signAudioBinding(secret,binding,expiresAt)`:
`wss://LIVE_ORIGIN/v1/audio/MEETING_ID?token=SIGNED_BINDING`. Configure Attendee's
`realtime_audio.per_participant` stream with mono PCM16/16kHz, matching the bot.
The gateway validates frames and streams speech recognition/TTS over Deepgram
websockets. It uses the coordinator's current cited project memory for answers.
Speech-start barge-in cancels local generation. Confirmed remote interruption
requires [the optional Attendee extension](../integrations/attendee/README.md),
a matching request ID and bot acknowledgment. A missing acknowledgment remains
`unknown`; it never proves silence. Real provider attendance/audio acceptance is
separate from the local websocket fixture checks.

Customer identities see only accepted/released summaries and knowledge explicitly
published with `audience:customer` by a release approver. They cannot read staffing,
internal artifacts, budgets, metrics, prompts or project-source text. Current board
membership and session revocation are checked for every action. Customer feedback
is evidence, never permission to execute.

## Verification commands

```sh
npm run build
npm test
npm run test:cli
npm run test:setup
npm run test:member
npm run test:hermes
WORKFLOW_TEST_DATABASE_URL=DISPOSABLE_POSTGRES node scripts/evaluate-v3.mjs
```

The V3 evaluation exercises real PostgreSQL and coordinator HTTP with isolated
board/execution/communication adapters. The guided setup evaluation builds and
starts the actual Compose installation. Neither is a claim about real customer
provider acceptance. The operator-selected pilot and provider accounts remain
an explicit final live acceptance step.


## Private workers and independent acceptance

In the operator dashboard, enable **Run the private worker supervisor** and the
metered model gateway, save, and redeploy. Guided setup creates a dedicated
supervisor token; do not reuse the bridge or member token. The optional Compose
`isolation` profile starts the supervisor. Its Docker socket is host-level
operator authority and is mounted only in that service. Use a dedicated Docker
host for the installation. The worker, egress broker and independent checks never
receive the socket. API version 1.47 is used by the bounded standard-library
[Docker Engine client](https://docs.docker.com/reference/api/engine/version/v1.47/).

Edit a project's policy through Projects → Staff. Select container isolation,
four approvals, a positive budget, and enabled developer/reviewer/security/
operations profiles as needed. Every assignment requires a reviewed access grant:
repository URL, actions (`read`, `write`, `test`, `commit`), approved system IDs
and spend. A private ordinary clone and private Hermes home are mounted into
that assignment only. Read-only grants mount the checkout read-only; write
without commit mounts `.git` read-only. Workers have a read-only root, no Linux
capabilities, no-new-privileges, process/memory/CPU limits and a private internal
network. Unapproved public egress is denied. Worker Git configuration never runs in the
trusted bridge: new commits leave the container as a bounded Git bundle, which
is copied without following symlinks, checksum-verified and imported into the
registered repository. Changed committed code requires explicit commit authority.
The runtime limit is enforced by
pinned Hermes and a durable supervisor watchdog. Unknown termination remains
unknown. Pause and cancellation seal model authority before stopping containers.
Live approver/gate access is rechecked during reconciliation; revocation queues
cancellation and invalidates authority. Shared legacy projects are not silently
converted to container policy.

Optional systems are a JSON object in a private file under the installation's
`runtime` directory. Set `NESTERAI_SYSTEMS_CONFIG_FILE=/etc/nesterai/systems.json`:

```json
{"tickets":{"projectIds":["PROJECT"],"baseUrl":"https://tickets.example.com/api","methods":["GET"],"paths":["/issues"],"headers":{"Authorization":"CONFIGURE_PRIVATELY"}}}
```

Approve `tickets` in the feature access gate. The worker calls
`http://egress:8080/systems/tickets/issues/...` with its own worker bearer token;
the broker injects system credentials. Only approved methods and path prefixes
are allowed; redirects and origin/path escapes are refused. Mutating methods
also require write authority. Supply package registries or other required
services explicitly through this boundary, or prepare required dependencies in
the trusted execution image/checks bundle. No arbitrary system is inferred from
source text. Broker credentials remain outside the worker namespace.

Autonomous review is opt-in. Configure independent specialist stages and a
named reviewer who delegates them:

```json
{"review":{"stages":["reviewer","security","operations"],"automaticAcceptance":true,"delegatedBy":"member:reviewer@example.com"}}
```

This object belongs inside `teamPolicy`. The delegate must be an internal
configured reviewer with live board access. Each stage gets its own registered
profile, exact delivered commit, read-only checkout and model allowance. Failed
criteria request corrections; stale reports cannot accept a newer commit.
Leaving `automaticAcceptance` false retains human acceptance after these reviews.
Automatic acceptance additionally requires independent operator-supplied checks:

```json
{"revision":"64-character-sha256-manifest","checksPath":"/etc/nesterai/checks/PROJECT","command":["python3","/checks/accept.py"],"environment":"independent acceptance","timeoutSeconds":120}
```

Save this as project `verification`. Place files in
`INSTALLATION/runtime/checks/PROJECT/`. Compute the exact checksum with:

```sh
python3 integrations/hermes/checks_manifest.py INSTALLATION/runtime/checks/PROJECT
```

No symlinks are accepted. A changed file requires a new checksum and reviewed
policy revision. The check process has `/checks` and the exact `/workspace`
read-only, writable `/tmp`, no credentials and no network. Copy source into
`/tmp` when the test needs build output. Dependencies must already be available
in the image or operator bundle; the independent process does not download
unreviewed dependencies. It receives `NESTERAI_ACCEPTANCE_CRITERIA` as JSON. Exit
zero and print one JSON object to stdout, with one exact criterion per entry:

```json
{"criteria":[{"criterion":"The exact approved criterion","passed":true,"evidence":"Observed behavior and actual measured value"}]}
```

Failures, missing/duplicate criteria, dirty/wrong checkouts, checksum changes and
nonzero exit prevent acceptance. Evidence records the actual output digest.
Long checks return pending, preserve their deadline across restart and are
stopped by the watchdog. The automated acceptance record names
`nesterai:review`, its delegate and policy revision. Release remains separately
authorized and requires deployment and operating evidence.

## Native board commitments

Map optional MCP tools `syncDelivery`, `createIteration`, `findIterations` and
native response fields `assigneeId`, `dependencyTaskIds`, `iterationId`. Iteration
read-back requires ID, native project ID, title, start/end and correlation ID.
Map each specialist's `boardUserId`. Enable project `board.syncDelivery` to sync
staffing/dependencies/current sprint. The iteration browser form explicitly opts
into creating a native sprint. Native dependencies are checked against the same
project. Uncertain mutations are reconciled through native read-back and durable
correlation; the coordinator refuses duplicate writes when a result cannot be
established. An adapter without these capabilities reports that configuration is
required. The legacy direct Huly path does not acquire them implicitly.

The planner emits grounded proposal keys, feature dependencies and design/plan
artifact dependencies. Unknown references, duplicate keys and cycles are rejected;
proposals are ordered before logical IDs are resolved. Proposed work still needs
its normal approvals.

## Semantic memory and native sources

With the coordinator model configured, new sources are compiled into reusable
subject keys across source types. Model output selects exact contiguous source
quotes and validated offsets; it cannot invent or paraphrase retained facts or
silently supersede conflicting accounts. Semantic question selection also reads
back exact current authorized claims. Failed classification retains unresolved
sections and a durable retry. Missing or ambiguous evidence stays a clarification.
Without a configured model, deterministic source sections remain the fallback.

The private sources file remains authoritative for its entries on each restart;
file-managed entries are visible in the console and edited in their file. Console
imports live alongside them and cannot reuse their identities. The file also accepts:

- `notion`: `pageIds` and/or `dataSourceIds`, with a private `token` and the common
  fields below. Reads Notion API version `2026-03-11` with bounded pagination and
  markdown completeness checks. See the [Notion markdown API](https://developers.notion.com/reference/retrieve-page-markdown).
- `board`: the destination project's existing board connection and authorized
  `actorId`; requires a complete read-only context mapping except for native Huly.

- `google_doc`: `documentId`, with a private read token or
  `googleOAuth:{clientId,clientSecret,refreshToken}`. Tabs, nested tables, owner
  and modified time are read from the native document and Drive metadata.
  See the [Google Docs get API](https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/get).
- `github_incidents`: `repository` and optional `incidentLabel` (default
  `incident`); captures matching issues and their discussions.
- `github_repository_prs`: one `repository`; captures PR rationale, issue
  discussion, reviews and inline comments. Individual `github_pr` sources remain
  supported.
- `ga4`: numeric `propertyId` and `report:{dateRanges,metrics,dimensions?}`,
  with Google credentials as above. Uses the native
  [GA4 runReport API](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport).

All retain the common project/actor/audience/retention/cadence fields. Collections
are bounded; narrow reports with more than 1,000 rows and repository scans that
exceed their pagination bound. Partial scans and sampled/truncated analytics are
refused. Source revisions include metadata, text and timestamps. Provider
credentials stay in operator files and are not retained as memory.

## Scheduled costs, invoices and outcome measurements

Set `COORDINATOR_AUTOMATIONS_FILE=/etc/nesterai/automations.json` to a private
JSON array. Each connection specifies unique `id`, `projectId`, authorized
`actorId`, `pollIntervalSeconds` (60–86400), and `kind`. The durable scheduler
rechecks authority before reading and before recording evidence. Examples:

```json
[
 {"id":"model-bills","projectId":"PROJECT","actorId":"member:owner@example.com","pollIntervalSeconds":3600,"kind":"billing_csv","provider":"configured-model-provider","endpoint":"https://billing.example.com/project-export.csv","headers":{"Authorization":"CONFIGURE_PRIVATELY"}},
 {"id":"hosting","projectId":"PROJECT","actorId":"member:owner@example.com","pollIntervalSeconds":3600,"kind":"infrastructure_csv","provider":"hosting-provider","endpoint":"https://billing.example.com/hosting-export.csv"},
 {"id":"product","projectId":"PROJECT","actorId":"member:reviewer@example.com","pollIntervalSeconds":300,"kind":"metrics_json","endpoint":"https://metrics.example.com/project-results"}
]
```

These are configured HTTPS exports, not universal account discovery or currency
conversion. Provider-specific CSV column names can be supplied in `columns`.
Billing CSV headers default to
`id,projectId,assignmentId,amount,currency,startsAt,endsAt`. Use stable invoice IDs,
completed UTC periods, decimal USD amounts (at most six fractional digits), and
explicit coordinator assignment IDs. Infrastructure needs
`id,projectId,amount,currency`, using a stable line-item ID. Rows must name the
configured project. Credentials belong in private headers, never the URL.

A model invoice allocates the complete actual charge to its named assignments;
multiple partial invoices cannot overwrite the same assignment allocation.
Completed, settled allocations at or below the meter match automatically.
Unknown allocations and excess charges remain `needs_review`, block new work,
and appear in the member billing form for an authorized approver to accept or
dispute with evidence. An observed project overrun stops active work. Matched
actual costs replace the corresponding meter estimates in total-cost metrics;
raw meter observations remain in the audit history. Infrastructure, verification
and human costs remain separate categories.

`metrics_json` accepts
`{projectId,observations:[{id,featureId,targetId,value,samples,windowStart,windowEnd,scopeHash?,codeRevision?}]}`.
Observations must name a released, current approved target and follow its release.
The result is met, missed or insufficient according to direction and minimum
sample size. `prometheus` instead takes a fixed HTTPS `endpoint`, `query`,
`featureId`, `targetId`, optional `projectLabel` (default `project_id`),
`windowSeconds`, `stepSeconds`, and `aggregation` (`mean`, `max`, `last`). One
complete project-labeled time series is required. Samples count observations,
not inferred users. `ga4_outcomes` takes `featureId`, `targetId`, `metricName`,
`sampleMetric` and a `ga4` source configuration bound to the same project. Use a
single aggregate report row and a completed date window. Analytics values do not
turn delivery acceptance into a business outcome without approved targets and
adequate samples.

## Independent practice evaluation

Set `teamPolicy.learning:{delegatedBy,automaticEvaluation:true}` and project
`evaluation`, using the checks spec above plus `metric`, `direction` and
`minimumSamples`. The evaluation process receives baseline and candidate practice
text as data in `NESTERAI_EVALUATION_INPUT`. It has only read-only `/checks`, no
repository, credentials or network. It must exit zero and print
`{baseline,candidate,metric,samples}`. The supervisor calculates pass/fail from
the configured direction and minimum sample size, records output provenance and
refuses replay under changed inputs or policy. The scheduler records evaluator
`nesterai:evaluation` and its delegation; it never automatically adopts a practice.

Protect the installation directory (0700). Keep import/system credentials in
operator-owned runtime files readable only through the trusted services' mounts,
and make checks readable by the non-root worker UID. Private worker containers
do not receive `/etc/nesterai`. Never add runtime configuration or reports to the
public artifact. Live provider consent, real-account acceptance and production
publication are separate operator-selected steps.

Reproduce the container boundary check with `npm run evaluate:isolation`. It
builds pinned Hermes, creates fixture-only containers/networks, checks actual
mounts/egress/credentials/verification/evaluation/pause/timeout behavior, and
cleans its own resources. No paid model or external-system write is involved.

### Telegram and WhatsApp project communication

The coordinator routes `telegram:<reference>` and `whatsapp:<reference>` destinations to native adapters. `TELEGRAM_NATIVE_ROUTES` maps each route to `{projectId, chatId, actors}` where actors maps numeric Telegram user IDs to member emails. `WHATSAPP_NATIVE_ROUTES` maps each route to `{projectId, recipient, memberEmail, optedIn, templateName, templateLanguage}`. Both route maps require exact project identity and an explicit current-member binding. Secrets stay in dedicated configuration fields, never route JSON. The [self-hosting guide](SELF-HOSTING.md) describes the setup forms, callback proxy and real-account test.

Telegram uses `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`; WhatsApp uses `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_PHONE_NUMBER_ID` and pinned `WHATSAPP_API_VERSION` (default `v26.0`). Signed WhatsApp callbacks bind both the Business account and phone identity. Telegram checks the callback secret, numeric user/chat identity and issued message ID. User-supplied names and emails in chat text do not establish identity. Both adapters check current project read authority for recipients and current workflow authority for decisions. Provider replies are bounded commands on issued requests, not arbitrary workflow instructions.

Only forward the configured public `/webhooks/telegram` and `/webhooks/whatsapp` paths to the coordinator. Preserve raw POST bytes for Meta signature verification. GET WhatsApp challenges require the configured verify token. Other coordinator routes retain internal bearer authentication. A native messaging destination with missing configuration fails explicitly instead of falling back to Slack or the portal. Persist the native-channel volume across updates; unknown send outcomes and interrupted journal locks require reconciliation before a retry.
