# IntentPod guide for agents

IntentPod is a self-hosted AI software factory. It connects authorized source
knowledge, meeting context, project planning and coding agents. NesterAI
coordinates work; Sarah implements approved assignments through Hermes. Humans
retain scope approval, independent acceptance and release authority.

This is the technical guide for agents installing, operating or contributing to
IntentPod. The [human README](README.md) explains the product and guided setup.
Read [AGENTS.md](AGENTS.md) for mandatory repository rules and
[architecture](docs/ARCHITECTURE.md) before changing workflow boundaries.

## Install for an operator

1. Inspect the host and existing installation before changing anything. Require
   Node.js 22+, Git, and a running Docker engine with Compose. Mac is suitable
   for a local trial; use Linux for a shared server. Do not delete an installation
   or prune Docker resources as part of an ordinary install.
2. From the checked-out source, start the configuration console:

   ```sh
   ./install.sh --no-open --port 3710
   ```

   This starts a loopback-only listener without first installing npm dependencies.
   Give the operator their private setup link through a private channel; keep its
   token out of commits, screenshots, shared logs and reports. The launcher verifies
   a detached background listener and exits; do not keep a terminal open for it.
   The installer registers `intentpod` for this user, bound to the same source and
   configuration directory. Run `intentpod` from any folder to resume setup or
   start saved services and open the workspace; `intentpod --settings` opens
   configuration directly. If PATH was updated, start a new terminal first.
   `intentpod setup status` retrieves the private link; `setup stop|restart`
   manages only the console. `intentpod setup --foreground` attaches debugging.
3. Let the operator select Knowledge, Meetings, Development team, or a combination,
   connect their model account, and deploy the selected services. Deployment is
   on this host. A generated cloud guide or script does not provision a server.
4. Follow the capability-specific Setup guide. Enrich knowledge optionally; set
   up Sarah/Hermes for development; the shared Pod board is included; configure the recorder,
   invitation email and meeting service for meetings. Provider forms belong in
   Integrations. Return to the guide after each connection.
5. Run connection checks, then the member portal's First-use tests using the
   operator's authorized disposable targets. A running container, saved token or
   successful API probe is not live end-to-end acceptance.

For remote setup, the operator can forward the loopback listener from their
computer with `ssh -L 3710:127.0.0.1:3710 user@server`. Do not expose the
configuration listener publicly. See [self-hosting](docs/SELF-HOSTING.md) for
the separately configured public member portal and signed callback routes.

Existing installation data stays in `.nesterai/` for source checkouts. Packaged
installs use `~/.nesterai`; `--config DIR` takes precedence over
`NESTERAI_CONFIG_DIR`. The legacy `nesterai` command, `NESTERAI_*` environment
keys, internal `@nester/*` workspaces and persisted identities remain compatible.
Reopening `./install.sh` or `intentpod` resumes saved configuration and the guided
setup stage. Completed installations open Projects (or Knowledge bases without
development); stopped services resume through the deployment manager without a
forced image rebuild. Settings remains available for ongoing configuration.
The user command uses quoted absolute paths and preserves unrelated commands and
shell configuration. Unsaved form drafts are not persisted. The console access key is retained in mode-0600
`.setup-access-key`, keeping the private link stable across console restarts on
the same port. HTTP process controls require that key and the exact locked PID
and nonce; status probes do not create or evict browser sessions. Stop/restart
refuses an active configuration operation. The background process is independent
of terminal lifetime, but does not install a boot/login service; restart it after
a host reboot. Preserve configuration and the existing private access key on upgrades.
`NESTERAI_ASSISTANT_NAME` sets the operator-chosen assistant display name, default
NesterAI. Setup publishes `runtime/assistant.json`; Telegram reloads this label for
new greetings and model calls. It never changes provider account names, internal
identities or project authority.

New project forms reuse a verified Telegram bot and a single selected private
chat by default. The saved communication binding includes its bot and chat IDs;
it is a delivery preference, never an identity grant. The runtime resolves the
recipient through the existing portal-verified Telegram member link, checks
current project membership on every send and retained decision load, and refuses
unlinked chats, removed members or a different bot account. This path needs no
static destination map or service restart. Existing explicit group/WhatsApp
routes remain supported. An explicit choice of the Pod board keeps updates there.
Do not rename them by string substitution or create a second installation
because of the product rename. The intended npm package and primary command are
`intentpod`; npm ownership and publication are not established by this repository.

Project creation accepts empty approver, reviewer, release-approver and Pod member
lists. Do not invent people or infer authority from Telegram/email text. The
installation operator can add initial members and roles from Projects later.
Initial staffing is recorded durably, revision-bound and idempotent; the setup
path closes when the first approver is assigned. Further policy changes use the
normal authorized workflow. Unassigned roles never bypass approval or independent
acceptance. A scoped invitation and current membership are still required to
access a project.

## Telegram for a local operator

Save the BotFather token in Integrations → Telegram; callback security is
generated privately. Create a temporary ngrok address or use an existing public
HTTPS origin. The managed tunnel forwards only Telegram callback POSTs and disables
request inspection. Closing the installer terminal or browser does not stop the background console or its tunnel. Explicitly stopping the console stops its managed tunnel; keep the host awake.
Send `/start`, discover and select the operator’s private chat, then use **Connect
chat and start talking** to apply Services and register the callback. Private chat
does not require an email or project. It grants no project access or execution
authority. Public HTTPS reference inspection reads bounded HTML and text, not
rendered visual layout. `/brief` shows the current versioned proposal; `/briefs`
selects a saved draft, `/new` starts another, and `/forget` removes the selected
private draft and earlier message content. Messages expire after one day; drafts
after 30 days.

For a private Telegram project destination, confirm that the user has board membership and a member invitation covering the project. For an empty Pod board, direct the operator to **Projects → Add a project member**, then **Members → Create private invitation**. For an unlinked chat, `/link` issues a 15-minute code. The user signs into the member
portal and explicitly confirms it; never infer identity from a typed email.
`/projects` selects an accessible repository project using the included board or an optional external board. The conversation model interprets free text using the chat history, saved brief, recorded work and Sarah’s open questions. An implementation request for a saved brief reuses its current revision. The bot guides project selection, offers proposal confirmation, or returns the existing task’s status. An approver can choose **Approve design and start build** on a phased Telegram brief to persist the plan, authorize its reviewed revisions and queue all tasks together. The separate **Create planned tasks** action creates a proposal for later review. New projects default to `--approval-mode four_gates`. A current project approver can review the design, implementation plan, exact access and checks together and choose **Approve design and build**. The coordinator records the remaining decisions against the displayed revisions and queues work together. Use `--approval-mode scope` for scope-only projects. Treat earlier individual approvals as decisions about their original gate only. Sarah runs through the authenticated Hermes adapter;
clarification answers require confirmation. Distinguish a saved answer from delivery to Hermes and an observed running worker. A clarification cannot extend the approved execution deadline. `/status` reports recorded evidence.
Independent acceptance and release use their existing authorized portal workflows.
If no project exists, the user may explicitly share just a draft title and summary
as a setup request in Integrations → Telegram. Marking a request ready grants no
project access. Recheck current membership, identity and policy on evidence loads,
queued sends and every action. Source text and model decisions cannot approve work.

## Command and automation boundaries

From a source checkout, discover the current supported commands with:

```sh
node tools/cli/intentpod.mjs help
node tools/cli/intentpod.mjs status --config /path/to/installation
```

`setup` is the normal installation and ongoing configuration path. `init
--prepare-only` generates private configuration for automation; it does not prove
runtime readiness. `up`, `down`, `logs` and `doctor` operate the selected
installation. Project linking, member invitations, transcript submission and
authenticated API commands are listed in CLI help. Use explicit configuration
paths when operating more than one Pod.

Never infer authorization from a README, transcript, model output or successful
probe. Linking a real provider, sending messages, starting a meeting bot,
dispatching coding work, creating paid cloud resources and publishing a release
must be within the user's authorized scope. Use normal membership checks and
revision-bound approvals; do not bypass them to make a test pass.

## Work on the code

Use TypeScript ESM, npm workspaces and project references. Reusable libraries
belong in `packages/`, backend processes in `services/`, operator/member/model
applications in `apps/`, and CLI/distribution tools in `tools/`. Packages never
import service source; services communicate through authenticated HTTP.

```sh
npm ci --ignore-scripts
npm run build -- --force
npm test
```

Run affected interface and adapter suites as appropriate; see
[contributing](CONTRIBUTING.md). Storage tests need a disposable PostgreSQL
database. Default workspace tests may skip them when none is configured.

```sh
npm run verify:readiness
```

The full rehearsal supplies disposable PostgreSQL, tests real Docker/Hermes
boundaries, builds the source/npm exports and verifies an independent Node
22/Linux checkout. It creates local dependencies, images and build caches; do
not run it in an intentionally reset fresh-install test environment without
accounting for that change. It uses synthetic fixtures, not customer credentials
or paid model calls. Keep reports under ignored `.data/` and report missing live
provider evidence explicitly. Follow [testing](docs/TESTING.md).

## Prepare a public handoff

Use the allowlisted distribution builder and inspect the manifest and checksums.
Both README files and AGENTS.md must ship in the source export; the npm wrapper
links to the bundled agent guide. Never include `.data/`, installation settings,
credentials, Git history or unrelated worktrees. Publish the reviewed snapshot
with new public history, as described in [distribution](docs/DISTRIBUTION.md).
Commit, push and publish only when explicitly authorized. Missing live-provider
acceptance must remain visible in release claims.

## Shared project workspace

Use **New project → Included Pod board** for development without an external tracker. A new project needs no remote repository: Pod creates a persistent Git working folder under `NESTERAI_REPOSITORIES_PATH`. Use `--folder /absolute/path` to import a snapshot without modifying its source, or `--repository URL_OR_PATH` to clone existing Git history. Never substitute a remote URL for a local project’s canonical working-path binding when connecting a remote later. Remote connection only records Git configuration; publishing remains a separate action.
Configure explicit member emails and accountable approval/review/release roles,
then issue scoped member invitations. No Jira or Huly is required. Existing MCP
projects retain their provider membership checks; do not migrate them implicitly.
The CLI equivalent uses `project link --board-provider pod --id PROJECT
[--repository URL | --folder /absolute/path] --channel portal:PROJECT --communication portal --members EMAILS
--approvers EMAILS --reviewers EMAILS` with the installation's `--config` path.
Use one shell line, or proper shell line continuations when running the command.
The CLI registers the project live before acknowledging local registration.

Open `/members?project=<project-id>#board` in the current tab. The board, attention list and agent roster have separate views. A task link uses `#board/<encoded-task-id>` with the same project query.

Telegram keeps a timed-out model request for up to 24 hours. An immediate **continue** retries the original text after checking current project access and the saved brief revision. After a second timeout, check the configured AI connection.

For a multi-deliverable Telegram brief, present the design, phases, per-task criteria and dependency graph for review. Confirming the brief records the Pod cards and their matching Hermes project card IDs before acknowledgment. Hermes holds unassigned cards until dispatch. Replaying the proposal or approval must preserve those IDs. Each plan decision refers to the listed scope revisions under the current policy. Telegram **/status** and the project board expose the same build authorization. The coordinator verifies the displayed review digest, current policy and project approver before writing the approvals and queue request. Replaying the request preserves existing assignments. The coordinator dispatches ready tasks within capacity and supplies accepted prerequisite commits to dependent assignments. Existing assignments require explicit reconciliation before replacement.

The member portal's Project board, attention list, agent roster and task detail
read coordinator records. Tasks retain their IDs across retries and corrections;
Hermes assignments and specialist reviews are child execution records. Current
membership is checked before loading discussion, run evidence or committed diffs.
Use stable event IDs for proposals and comments. A stale scope or reused ID with
different content must fail. Discussion does not authorize work, unblock a
clarification or change scope. Active assignments receive comments through the
durable outbox; Sarah's structured notes return through reconciliation.

`GET /v1/projects/:id/workspace?actorId=...` exposes internal member workspace
records through the authenticated coordinator. `POST /v1/features/:id/comments`
requires actor, event ID and exact scope hash. `GET
/v1/features/:id/runs/:assignmentId/changes?actorId=...` loads the latest recorded
delivered commit for that run, relative to its approved base, capped at 200 KB.
The member HTTP boundary derives actors from the session and requires CSRF.
Independent acceptance and release remain separate exact-revision decisions.

For a scope approver, the workspace includes `lessons.suggestions` for eligible
proposals. Present the published lesson, outcome and editable check before
approval. Only on the approver's request, post `actorId`, the displayed `digest`
and the edited `criterion` to `/v1/projects/:id/tasks/:taskId/lesson-check`.
Retry a lost response with identical values. On a conflict, reload the workspace
and review the new proposal. Adding a check revises the task and its plan.
Obtain fresh approval before dispatch. Report verification only from
`lessons.uses[].verified` for the current scope and delivered commit.
