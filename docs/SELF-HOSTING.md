# Run IntentPod

NesterAI coordinates approved product work through configured board MCP connections. Sarah implements it through Hermes. Members can follow work and make authorized decisions in the browser; Slack and meeting capture are optional integrations.

## Install

Use a host with Docker and its Compose plugin, Git and Node.js 22 or newer. One operator installs Pod; teammates use their browsers.

After `intentpod` is published to npm, either launch directly or install its command globally:

```sh
npx intentpod@latest
# Or:
npm install -g intentpod
intentpod
```

The single package includes the complete sanitized runtime source. Setup builds and starts your selected services; selecting **Development team** installs Hermes in Docker on the Pod host and configures Sarah’s coding profile during deployment, unless an existing Hermes bridge is selected. There are no separate npm installs for the coordinator, member portal, board adapters or Hermes. Provider accounts and optional external services remain yours to configure. No npm publication or package-scope ownership is established by this checkout.

For the public GitHub/source route, clone the reviewed public repository, enter its directory and run:

```sh
./install.sh
# Or, on any platform with Node.js 22+: npm run setup
```

Use the published repository URL from your release announcement. A verified source archive supports the same commands after extraction. See [distribution](DISTRIBUTION.md) for manifest verification and the public-source boundary.

The private Pod console starts with **Capabilities / preflight → Models → Deploy**. Choose one or more capabilities; no board, Slack account or project is required to deploy. Once deployed, the console remains the service configuration interface. Its navigation includes **Setup guide**, **First-use tests**, **Knowledge bases**, **Members**, **Integrations**, **AI accounts** and **Services**. Selecting development adds **Coding agents**, **New project** and **Projects**; selecting meetings adds **Meeting assistant**. Add capabilities later from Services. A later service failure opens the management console instead of restarting first-time onboarding. Preparation installs npm dependencies and builds the runtime.

After core deployment, the **Setup guide** persists this order: **knowledge ready → Sarah → included project board → NesterAI meetings → meeting invitation email → chat and notifications → verification**. A configuration link opens its own tab with **Return to setup and continue**; the return step survives a reload. Knowledge-base forms stay in Knowledge bases, provider forms stay in Integrations, Hermes setup stays in Coding agents, and project creation stays in New project. Older saved project-stage bookmarks resume at verification.

The knowledge stage confirms the service is available, including when there are no named shared collections yet. Every new project receives a project knowledge base with its project name and membership. Optional shared collections and approved company guidance preserve their own access; project-private content is not automatically published across projects. **Knowledge bases → Enrich knowledge** links to uploads and source connections, and shows import status without exposing provider credentials. Repository imports accept up to 50 explicit Markdown/text paths, pin a single commit per scan and never execute code. The coding checkout is connected with its project.

Coding agents discovers the host’s Hermes command and Pod’s managed services separately. Discovery alone does not establish a working bridge. The board stage explains the included shared board and optional external MCP connection. Integrations retains local Linux Huly + MCP preparation and server/cloud-agent instructions. Neither stage creates a project.

Meeting setup explains Attendee’s recorder role and offers the local, AWS/server and existing-recorder paths through Integrations. After the API and signed callback are configured, return to enable the meeting receiver; a project or optional shared knowledge base can be created afterward. The dedicated invitation email uses a Google calendar account the operator chooses or creates with the provider. Integrations → Google connects that account, reads existing calendars, verifies the selected mailbox through the calendar flow, and saves explicit dedicated-account and scheduling choices before applying runtime settings. Microsoft Graph project email is a separate integration. A live permitted meeting must still verify invitation handling and transcript delivery.

The guide filters stages and navigation by `NESTERAI_CAPABILITIES`. Knowledge-only and meetings-only installations verify the core and NesterAI account without requiring a repository, project board or Sarah. The meeting recorder remains optional for transcript-upload workflows. Disabled providers are not probed simply because older credentials remain saved. Hidden bookmarked stages advance to the next applicable stage; saved configuration remains intact.

On supported local hosts, recorder preparation, private storage settings, startup and health checks have separate progress states. The storage form writes only the pinned upstream AWS bucket, region and credential fields; generated application/encryption secrets are preserved, blank credential fields preserve saved values and secrets are never returned. Start runs the repository installer with bounded timeouts, migrations and a local dashboard check. Huly still requires its interactive domain/storage/workspace choices before authenticated MCP discovery and access checks. External account creation, transcription-provider setup and public HTTPS routing remain explicit operator steps.

**First-use tests** opens the member portal with current destination access. Knowledge testing submits a small marker document through normal custody, waits for completed compilation and verifies an exact retained-revision citation. A meeting test starts no bot by itself: the member uses the ordinary host-permission attendance action, speaks the run phrase and later selects the owned recorder request and retained meeting notes. The checker reads the ended recorder transcript and compiled source for that phrase. Sarah’s test creates only a proposed one-file documentation change with proposed design/plan artifacts; normal scope, access, budget, go-ahead, review and acceptance gates remain required. Proof requires passing checks and independent review/acceptance of the same code revision. Real tests may use configured model and recorder services and are initiated by the member.

Run identities and evidence receipts survive member-portal restart. Read/check actions reauthorize current membership; operator summaries expose status and destination references, without retained source text or provider credentials. Source/code/configuration changes invalidate displayed proof. Tests do not expand membership, self-approve work or merge changes. No live-provider acceptance is implied by automated fixture tests.

The final verification runs read-only provider/API and container checks. It does not install apps, invite Slack bots, join meetings or dispatch coding work. Current core, AI, Hermes and included-board checks are required to continue to New project; meetings, invitation email and Slack are optional for a coding project and retain their own incomplete statuses. Saved configuration or board revisions invalidate the final verification. New project checks repository access and current project membership when registering and preparing resources.

| Selection | Setup after deployment | Required external integrations |
|---|---|---|
| Knowledge | Create a knowledge base, add reader/editor/owner emails, invite them, then add documents and ask source-backed questions in the member portal. | NesterAI model provider; no tracker, repository, Slack or Attendee. |
| Meetings | Create a knowledge base and invite members. Upload transcripts for retained notes. For live attendance, connect Attendee and its signed webhook in Integrations, review readiness and enable capture in Meetings, then apply Services. | NesterAI model provider; Attendee only for live capture. Personal calendar connection is optional. |
| Development team | Verify setup, then create a local project with the included board in New project. Existing trackers and Git repositories are optional. | NesterAI/Sarah models; Git access only when connecting an existing repository; select **Development team** and apply Services to install Hermes in Docker on the Pod host, or link an existing Hermes installation from Coding agents. |

Selections can be combined. Meetings and knowledge never require a development project. Knowledge bases have their own membership; invitations alone do not grant access. Readers can read and ask questions; editors and owners can submit sources or meetings. The operator manages standalone membership from Knowledge bases using revision checks. Project knowledge uses current Pod membership for included boards, or live provider access for external boards. Attendee is a separately licensed provider. Integrations offers a pinned upstream local-test installer; production bots require the upstream isolated deployment.

To add a capability later, open **Services**, select it, verify any newly required model settings under **AI accounts**, then apply deployment. Disabling stops its services and blocks its API actions without deleting knowledge bases, sessions, source memory or development history. Development processing resumes when enabled again. Keep the same installation configuration and database volumes; `docker compose down --volumes` deletes persistent data.

The AI accounts page shows **NesterAI** for every selection. Selecting **Development team** shows a folded **Sarah** row sharing NesterAI's settings by default. Choose **Use separate configuration** for independent Sarah settings. Verification checks only the agents required by the selected capabilities; standalone meetings and knowledge do not ask for Sarah credentials.

OpenAI supports API keys or **ChatGPT subscription · sign in**. Choose **Continue with ChatGPT**, authorize plan usage in OpenAI’s browser window, then choose a model from that account’s catalog. Existing connections can be selected independently for each agent, reauthorized, or disconnected. **Add another account** creates a separate registration. No OpenAI API key or OAuth client secret is needed for this option. Eligible plans, models and usage limits are controlled by OpenAI; NesterAI never falls back to API billing. See OpenAI’s [open-source sign-in instructions](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) and [inference contract](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference).

Subscription authorization requires the printed `http://127.0.0.1:PORT` setup URL. For remote installations, forward the same callback port to the host. Keep setup running during consent. Credentials are stored atomically with owner-only permissions in `CONFIG/model-auth/accounts.json`. The optional private `models` Compose service renews tokens and translates text and function-tool requests to OpenAI’s public Responses endpoint. It has separate service identities for Sarah and NesterAI, no host port, and no repository or Docker access. Keep this directory private and out of source control and shared backups. Disconnect removes local credentials; if remote revocation cannot be confirmed, review connected apps in ChatGPT.

Claude uses **Anthropic API keys** from the [Claude Console](https://platform.claude.com/settings/keys), with Hermes retained as Sarah’s execution engine. The NesterAI coordinator calls Anthropic’s Messages API directly. Claude Pro and Max subscriptions can’t be connected: Anthropic doesn’t allow other products to sign in with a claude.ai account. Enter a model ID such as `claude-opus-5-5` or `claude-sonnet-5-5`; aliases work too. Verification reads the account’s whole model catalog, and reports a rejected key or an unknown model by name. Other providers use their configured API credentials.

**Execution limits:** OpenAI subscription inference does not support the output-token ceiling used by NesterAI’s strict monetary meter. Sarah subscription mode therefore refuses deployment/startup when `NESTERAI_MODEL_PROXY_ENFORCED=true`; use API keys for strict per-request dollar budgets and private container execution. NesterAI can independently use a subscription while Sarah uses API keys. Subscription translation supports text and function tools, and requires a confirmed completed response with usage; images, audio and other input types fail explicitly. Optional meeting-ingest and answering services keep their own API-backed configuration.

The wizard saves progress in a durable installation configuration directory with private filesystem permissions. The packaged command defaults to `~/.nesterai`, independent of your current directory. `--config /path/to/installation` takes precedence over `NESTERAI_CONFIG_DIR`; source-checkout automation otherwise keeps using `.nesterai` in its current directory. The npm package needs no `--source` argument or source Git download: its verified runtime is materialized under `CONFIG/source/VERSION-BUILD_ID` before setup writes dependencies or builds services. Secrets stay on the setup server and are not returned to the browser after saving. Re-run the same command to resume. Connection checks perform real requests; a configured field does not count as a verified connection. Docker deployment progress and service health are shown separately from account readiness.

Fresh installations have distinct persisted Compose project names. The source installer registers one user command, `intentpod`, bound to the installation's source and configuration directory. Run it from any folder: unfinished setup resumes; completed setup starts stopped services and opens the workspace. **Settings**, or `intentpod --settings`, returns to configuration. For remote hosts, run `intentpod --no-open --port 3710` there (or the source installer on first use), forward port 3710 with SSH, and open the printed private link. The console runs independently in the background. Closing the terminal or browser leaves it and deployed services running. `intentpod setup status` prints its link; `intentpod setup stop` and `intentpod setup restart --no-open` control only the console. `intentpod setup --foreground` attaches debugging. After a host reboot, run `intentpod` again; the detached process does not install a boot service.

A model provider account powers the agents. Add existing board, communication and capture accounts only when you need those integrations. The interface supplies the connection fields and provider links. Google calendar connection requires your own OAuth application credentials and consent. A meeting invitation email is the actual dedicated calendar account you connect; setup does not create a mailbox. Use a dedicated account because enabled scheduling processes meeting events on its selected calendar. Attendee can be an existing installation or a separately prepared test service; the connection test remains required.

Slack and Attendee callbacks must reach the deployment through a public HTTPS reverse proxy. The guided setup explains the callback routes. Local service health does not prove that those external callbacks can reach your host. Do not expose the setup server or coordinator directly to the public internet.

The default stack includes workflow PostgreSQL, managed Hermes/Sarah, the execution bridge, NesterAI coordinator and member portal. The optional `foundation` profile adds meeting-ingest, Slack, answering and the membership authority. Foundation initialization performs an authorized backfill before answering starts; missing configuration or a corrupt checkpoint fails visibly.

The CLI remains available for unattended installations:

```sh
node tools/cli/intentpod.mjs init --prepare-only
# Supply your private .nesterai/.env through your deployment system.
node tools/cli/intentpod.mjs up --profile foundation
node tools/cli/intentpod.mjs doctor
```

`init` without `--prepare-only` prepares configuration and starts the stack directly. See [deployment configuration](../deploy/self-hosted/compose.yml) for service packaging and the environment reference below for automation.

## Service configuration and optional providers

All provider settings live in **Integrations**, grouped into included Pod services, optional services to set up, and external accounts to connect. Members puts invitations and access requests first; the reachable portal address and sign-in settings are under Advanced. Meetings shows separate upload, Attendee API, signed callback and Pod capture readiness. Services describes each included component in plain language and keeps container IDs under Technical details. It reads actual Docker container state; a saved URL, enabled capability or healthy Pod does not establish provider readiness.

Members can chat with NesterAI in the member portal (**Chat with NesterAI**) with no messaging integration. It uses their member account, and project updates, Sarah's questions and approval requests arrive there. Telegram and WhatsApp Business are alternatives to Slack and Teams for development project updates, scope decisions and clarification replies in tools your team already uses. None is required; the member portal remains available for detailed design/access/go-ahead approvals, reviews, knowledge and meeting notes. Free-form mobile chat is not imported into knowledge automatically.

Open **Integrations → Telegram** and save a dedicated BotFather token. Pod creates
its callback verification secret automatically. On a local laptop, use **Create
temporary ngrok address** after installing ngrok and connecting its account. This
forwards only the signed Telegram callback route, with ngrok request inspection
disabled; internal APIs and the setup console stay private. Keep the computer awake while using a UI-managed tunnel. Closing the installer terminal leaves the background console and its tunnel running. Explicitly stopping the console stops its owned tunnel. For a server, supply
its public HTTPS origin instead.

Send `/start` to the bot, select **Find my Telegram chat**, then **Connect chat and
start talking** on your private chat. This applies Services and registers the
callback. No email or project is required to talk to NesterAI. Only private chats
explicitly selected by the operator can use the model. Private conversations use
a separate durable namespace and retain at most five prior exchanges for context.
Personal messages expire after one day; saved draft briefs expire after 30 days.
No project data or actions are available until current membership is verified. Limits are 20 messages per minute and 100 per day per selected chat. Unknown
send outcomes are retained for reconciliation rather than automatically resent.

In the private chat, describe an idea or share a public HTTPS reference. NesterAI
can inspect HTML text and structure, save a draft, and revise it as you discuss
requirements. It cannot verify visual layout or JavaScript-only content. Use
`/brief` for the current draft, `/briefs` for earlier drafts, `/new` for a separate
idea and `/forget` to remove the selected private draft and earlier chat content.
Shared project proposals and approvals follow project retention separately.

When ready to build, use `/link`, open the team portal on the Pod computer (or its
configured public address), sign in and explicitly confirm the 15-minute code.
A typed email is never sufficient verification. Use `/projects` to select a
connected project that your member account can access. Review the brief, create a
project proposal, then review and approve design, plan, repository access and
go-ahead. The final **Approve this scope and queue Sarah** button starts the
approved assignment. `/status` reports recorded state, checks and artifact links.
Sarah's questions return to the chat; type an answer and confirm it before sending.
Scope changes require new approval. Independent review and release remain separate
in the team portal; completed coding does not mean accepted or published.

If no project is available, choose **Request project setup** and confirm sharing
only the draft title and summary. The administrator sees it in **Integrations →
Telegram**, connects the board/repository through **New project**, invites the
member, then marks the request ready. The notification grants no access; return
to `/link` and `/projects` to continue. For remote users, configure
`MEMBER_PORTAL_PUBLIC_URL` with a securely exposed HTTPS member-portal address;
loopback links work only on the Pod computer. Keep coordinator operator APIs private.

**Project destinations** are optional during initial bot setup. Configure them
when choosing Telegram for a development project: map each user ID to their current
project member email. Groups require a bot administrator and every human member
mapped; Pod verifies audience and project access before sending private updates.
Project approvals still bind the exact issued request, scope and current authority.


Open **Integrations → WhatsApp Business** to save Meta’s Business account and phone number IDs, system-user access token, app secret and a private webhook verify token. Use an approved body-only notification template with one `{{1}}` text parameter, such as `Pod update: {{1}}`, and save its exact name and language on the destination. Pod uses templates for proactive notifications, including outside the 24-hour reply window. Only individually opted-in phone numbers or business-scoped user IDs are supported. This does not link a personal WhatsApp account or WhatsApp group. Meta owns account approval, template approval, billing and opt-in requirements. See the [official service-message rules](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages).

The destination form generates a reference if left blank. For a new project, choose that saved destination under **New project → Where should project updates go?**; its Pod reference comes from the destination while the project name comes from the board. For an existing project, save a destination against that project, apply Services, then choose it under **Projects → Team and approval settings → Project communication** with an authorized approver and a new policy revision. Channel changes invalidate affected approval/execution authority through the normal policy workflow.

Set `COORDINATOR_PUBLIC_URL` to the public HTTPS origin routing the configured webhook endpoints to the coordinator. Apply **Services** before callback registration. For Telegram, choose **Register Telegram callback**, then check the connection. The button refuses a bot whose callback belongs to another service, and preserves pending updates. For WhatsApp, enter `/webhooks/whatsapp` and the same private verify token in Meta’s app dashboard, subscribe to the `messages` field, and check the Business phone and template connection. API checks do not send messages and do not prove a delivery or reply.

A reverse proxy must expose only `/webhooks/telegram` and/or `/webhooks/whatsapp` from the coordinator’s private loopback port (default 3500). Preserve Telegram’s `X-Telegram-Bot-Api-Secret-Token` header and Meta’s `X-Hub-Signature-256` header and exact POST body. WhatsApp also requires GET for callback verification. Keep `/v1/` and operator APIs private; do not expose the whole coordinator listener. Both services require a reachable HTTPS callback.

For a real test, create a permitted project proposal and verify the update reaches the configured destination. Use Telegram’s buttons, or reply to the issued message with `APPROVE`, `REJECT`, or `ANSWER your clarification`. An unquoted reply must include the displayed reference after its command. Provider signatures/secrets, the exact issued request, mapped member email, destination, scope and expiry are checked. Decisions enter durable custody before HTTP acknowledgment; current authority and execution gates are checked again when work resumes. No mobile reply bypasses design, plan, access or go-ahead requirements.

Delivery receipts are stored in the coordinator’s persistent native-channel journal. A timeout does not cause a blind duplicate send. WhatsApp can reconcile a lost send response through signed delivery status and its opaque correlation reference. Telegram has no equivalent sent-history query; an uncertain send remains blocked for operator reconciliation. Stop workers before inspecting or repairing interrupted journal locks. Never delete a receipt to force a retry without checking the provider first. A changed destination or identity mapping invalidates old message correlation. Real-account delivery/reply acceptance remains required.

The **Boards** integration accepts the common HTTP MCP configuration shape:

```json
{"mcpServers":{"jira":{"type":"http","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer PRIVATE_VALUE"}}}}
```

Import fills the private connection form. It does not execute a command or contact the endpoint until discovery. Stdio command configurations, unresolved environment placeholders and legacy SSE are rejected with guidance. HTTP transport configuration is separate from provider-specific tool, result-field and live-access mappings. Keep these private JSON credentials out of Git.

Optional services start with a hosting choice, before connection fields:

- **Set up in Docker here** prepares the service on the host running the Pod console. Attendee preparation downloads pinned upstream source, builds its Docker images and creates private settings. Huly preparation downloads its pinned source and creates the separate authenticated MCP configuration; it requires Linux, Docker, Git, OpenSSL, envsubst and at least 8 GB RAM. Unsupported hosts show the server alternative.
- **Use a server / cloud** explains how to run the downloaded [Huly + MCP script](../deploy/providers/huly.sh) or [Attendee trial script](../deploy/providers/attendee.sh) on a host you manage. Pod does not create cloud resources. For production Attendee, follow the upstream Kubernetes deployment guide instead of treating the Celery trial as production bot isolation.
- **Connect an existing service** opens its address and credential fields. Saved installations reopen this path automatically. Your existing service can be hosted on AWS, another cloud or your own server.

Browser preparation uses authenticated, CSRF-protected operations with visible progress. Only the two allowlisted repository scripts can run; browser input cannot supply a command, path, URL or environment. Files stay under `CONFIG/providers/PROVIDER`, with private permissions. Scripts and their start command are retained there so setup can be resumed. Separate provider directories use distinct Compose project names. A preparation receipt records files/images prepared, never service health or connection readiness. No provider is installed merely by opening its page or choosing a path.

After **Attendee** preparation, use its private recording-storage form (or edit `CONFIG/providers/attendee/source/.env` on the host). Choose **Start recorder and check health**, then create and verify the Attendee account, obtain a project API key and configure transcription. The **Local account confirmation** command shows its development email link privately in the host terminal; forward port 8000 when the recorder runs on a remote host. Use an HTTPS service address reachable by Pod containers; a localhost address on the host alone is not sufficient. Configure the signed public Pod callback under the connection path, test the API, then enable attendance from Meetings and apply Services. The recorder does not need to run on the same host as Pod. A real permitted meeting must still verify transcript delivery.

After **Huly + MCP** preparation, run the displayed start command interactively. Upstream Huly asks for domain and storage settings. Create the Huly workspace/account and publish its MCP endpoint through your HTTPS reverse proxy to private port 3087. Choose the connection path in Pod, enter its address and private credentials, discover tools and verify the project/action membership mapping. The MCP bearer key and Huly account token are different credentials. A running container alone cannot grant project access.

The recorder’s cloud path also offers an **AWS launch script** and **instructions for a cloud agent**. The AWS script defaults to `plan`, writing private EC2 user data and a stable launch token without creating resources. After reviewing cost and network access, supply `AWS_REGION`, an Ubuntu 24.04 amd64 `AMI_ID`, `INSTANCE_TYPE`, `SUBNET_ID`, an existing `SECURITY_GROUP_ID` and `KEY_NAME`; run its `create` mode with `NESTERAI_CREATE_AWS_INSTANCE=yes`. It launches only that selected instance and prepares the pinned trial installer. Recording storage, account/project credentials, transcription, HTTPS, starting the recorder and the signed Pod callback still need configuration. User data contains no provider credentials. Agent instructions cover an existing host or another cloud, including production deployment requirements.

Provider scripts preserve existing private settings and refuse an unexpected source revision. They do not create Pod projects, join meetings or grant memberships. Keep their recording-storage and transcription account setup separate from NesterAI's AI model account.

Slack can run its project notification/approval connector independently using `SLACK_CONNECTOR_ENABLED=true`. Configure its bot token, signing secret, app ID, pinned workspace, operator channel and public callbacks in Integrations. Apply from Services. The core Slack overlay excludes legacy answering; conversational wiki Q&A still requires the foundation answering service.

The project stage and **Projects** lead to the first missing prerequisite: set up coding agents, check Pod services, verify AI settings, or connect and verify a project board. A saved board endpoint alone does not pass its capability/access checks. New projects need only a name and use the included board and a persistent local Git working folder. Importing existing files, connecting Git and assigning members or decision roles are optional at creation. Approval and independent acceptance wait for their roles to be assigned; Slack, calendars and Attendee are optional.

**New project → Create project** uses your name (or the selected external board project’s name), prepares its working files, creates `CONFIG/projects/ID/knowledge`, and prepares its Hermes Kanban board. NesterAI uses the shared coordinator with isolated project context. Accepted source memory and compiled wiki remain in PostgreSQL; the folder is an operator inbox and files must be uploaded through the member portal. Preparation does not submit work or invoke a model. If preparation fails after registration, use **Finish project preparation** on the saved project to retry without registering another project. Changing its board or repository invalidates the recorded preparation identity.

## Team members without administrator access

Deploy core first, then add a board connection and project from the dashboard. The selected connection supplies live project membership checks; Slack and calendar connections remain optional. The operator creates private member invitations after deployment. Members join through their browser, submit transcripts, follow work, and make only the decisions their current project policy permits. Optional meeting-link capture works without a Google calendar or Slack approval. See [member onboarding](MEMBER-ONBOARDING.md) for shared OAuth configuration, approval requests, invitation revocation and persistence.

## Add board integrations after deployment

Open **Integrations**, choose a Huly preset, Jira MCP or custom MCP, and enter your existing endpoint. Private HTTP headers are write only: blank fields preserve saved credentials. Save the transport draft and discover the server’s actual tools. A transport connection alone is not project ready.

Map task read/create/update/comment tools, project discovery and the live access tool to their real input schemas. Map returned task/project fields using dot paths and choose exact native statuses for each delivery state. The access tool must verify the requested email, project and action; a configured endpoint or operator checkbox cannot grant membership. Huly tool-name suggestions do not provide a generic authorization shortcut. The optional direct Huly foundation below remains available for existing deployments.

Save the mapping and run the capability check. It validates schemas and reads projects without creating test tasks. A successful schema check does not prove task writes, Slack callbacks or a completed delivery. Headers are encrypted in the coordinator’s persistent connection registry. Reopen the saved connection to rotate credentials; bound project identity mappings cannot be silently changed.

The Huly and Jira connection presets configure board access; they do not provision a board. Use the separate Huly setup path if you need a server, then connect its compatible MCP endpoint.

## Optional legacy integration configuration

| Configuration | Purpose |
|---|---|
| `SARAH_MODEL`, `SARAH_MODEL_PROVIDER`, `SARAH_PROVIDER`, `SARAH_AUTH_MODE` | Sarah’s model, selected provider and authentication (`api_key` or `chatgpt_subscription`). Setup derives Hermes’ runtime provider and endpoint. |
| `SARAH_BASE_URL` | Explicit custom endpoint saved into Hermes’ model configuration. For example, use `SARAH_PROVIDER=custom` with a configured DeepSeek endpoint and `DEEPSEEK_API_KEY`; a generic OpenAI key is not forwarded to an unrelated provider. |
| `COORDINATOR_LLM_PROVIDER`, `COORDINATOR_AUTH_MODE`, `COORDINATOR_PROVIDER_API_KEY`, `COORDINATOR_LLM_MODEL` | NesterAI’s independently selected provider, authentication, private API key and model. Setup derives runtime `COORDINATOR_LLM_BASE_URL` and `COORDINATOR_LLM_API_KEY`; the latter holds a scoped internal credential in subscription mode. |
| `NESTERAI_MODELS_SHARED`, `NESTERAI_MODELS_SHARED_FROM` | Setup defaults to shared configuration owned by `nesterai`, deriving Sarah’s settings from NesterAI. Choose `false` for independent settings. Older shared installations without an owner retain their Sarah-owned mapping until saved through setup. |
| `NESTERAI_MODEL_AUTH_DIRECTORY`, `NESTERAI_MODEL_GATEWAY_ENABLED` | Setup-managed private subscription directory and optional gateway profile. Sign in through setup rather than hand-writing OAuth tokens. |
| `HULY_MCP_URL`, `HULY_MCP_GATE_TOKEN` or `HULY_MCP_TOKEN` | Hosted MCP endpoint and its endpoint credential. |
| `HULY_URL`, `HULY_WORKSPACE`, `HULY_TOKEN` | Board origin, workspace and automation account identity. The account token is distinct from the endpoint credential. |
| `HULY_STATE_MAP` | JSON mapping from delivery states to exact board workflow status names. |
| `KNOWLEDGE_AUTHORITY_URL`, `KNOWLEDGE_AUTHORITY_SECRET` | The existing read-only authority service, used for current project membership checks. |
| `SLACK_BOT_TOKEN`, `SLACK_TEAM_ID` | Outbound delivery messages and identity lookup. |
| `SLACK_SIGNING_SECRET`, `SLACK_APP_ID`, `SLACK_APPROVED_CHANNEL_ID` | Existing Slack connector’s signed inbound request and routing configuration. |
| `COORDINATOR_ACTOR_EMAILS` | Optional operator-managed actor-to-email mapping. Membership is still checked against the authority service on each protected action. |

The dashboard separates running core services from integration readiness. Container liveness alone does not establish delivery readiness. For Huly, task IDs and project IDs must be unambiguous within the configured workspace. Configure the project’s stable Huly identity used by the membership authority and verify it against the MCP server.

Delivery states include `awaiting_approval`, `ready`, `running`, `blocked`, `in_review`, `accepted`, `released`, `pause_requested`, `paused`, `cancel_requested` and `cancelled`. More than one state may map to the same native board status. Configure every state used by the project. The adapter refuses an unmapped transition or an unverified revision overwrite.

Slack needs permission to post delivery messages and read the relevant channel history for uncertain-delivery reconciliation. Identity resolution needs the relevant user/email permissions. Enable interactivity with the connector’s `/slack/interactivity` endpoint and events with `/slack/events`. Assign the app to the project channel. Approval and clarification responses remain bound to a feature, scope hash, actor and expiry.

The guided interface generates a Slack app manifest with the scopes and callback routes. After deploying and making the HTTPS endpoint reachable, verify the Events request URL in Slack’s app settings. Slack requires that verification even when the URL came from a manifest; see the [official manifest reference](https://docs.slack.dev/reference/app-manifest/).

## Link projects without redeploying

Open **Projects**, select a saved MCP connection and discover/test its board projects. Choose the project’s native identity and start with new local files, import an existing folder or connect Git. Members and decision-role emails can be added later. Browser updates use the member portal by default. Registration writes the versioned binding to the running coordinator immediately; repeat the same process for subsequent projects.

For automation, the CLI preserves the existing direct Huly default when `--connection` is absent:

```sh
node tools/cli/intentpod.mjs project link \
  --id pilot --repository https://git.example.org/team/product.git \
  --connection team-board --board-provider mcp \
  --board-project NATIVE_PROJECT_ID --workspace NATIVE_WORKSPACE_ID \
  --communication portal --channel portal:pilot \
  --approvers member:owner@example.com --reviewers member:reviewer@example.com
```

The selected connection must pass its capability/access mapping checks. The command clones into the installation repository directory, records the base commit, persists `board.connectionId`, provider, workspace and project, and registers the binding live. An identical repeat preserves the project; policy changes require a new `--policy-revision` and coordinator validation. Git access comes from the installation’s normal credential storage. Existing saved foundation bindings remain usable through the legacy adapter.

The project’s current configured branch is resolved into an immutable code revision for each proposed scope when the execution adapter supports base resolution. Keep the local integration branch synchronized through the project’s normal approved source-control process; the coordinator does not infer merge authority from a meeting.

For an existing Hermes installation, open **Coding agents**, run discovery, then choose **Link existing Hermes**. The downloaded local link script accepts an explicit existing Hermes home and preserves its files. It starts the Pod bridge on loopback port 3400; provide a private HTTPS route reachable from Pod’s containers. For another host, use the downloaded cloud-agent instructions and configure the project registry and repository paths on that host. The native link helper supports API-backed models; Pod’s subscription gateway remains available through the managed Docker runtime.

Enter its address and write-only `HERMES_EXTERNAL_BRIDGE_TOKEN`, then choose **Verify and link existing Hermes**. This checks authenticated `GET /v1/setup` on the host and from the coordinator container. The external key is separate from the managed bridge key. Changing the address or key invalidates the applied verification. The external override stops the managed Hermes services while preserving their volumes. Project preparation subsequently verifies repository access and creates the scoped Kanban board. Read [Hermes integration](../integrations/hermes/README.md) for the registry, isolation and version contract.

## Feed meeting context into delivery

Configure the existing meeting-ingest service with `COORDINATOR_INTERNAL_URL`, `COORDINATOR_INTERNAL_TOKEN` and `COORDINATOR_PROJECTS_FILE`. The project file uses the same bindings as the coordinator. Only meetings linked to a configured project are handed off.

The ingestion pipeline persists the delivery event before committing the ingestion result. A separate outbox retries delivery to `/v1/meetings`; the coordinator takes durable custody before invoking the planning model. Meeting text proposes work and cannot authorize execution.

For an uploaded transcript:

```sh
node tools/cli/intentpod.mjs meeting --project pilot --file meeting.txt
node tools/cli/intentpod.mjs status
```

NesterAI proposes tasks and sends an approval request through the project’s configured member portal or Slack channel. Sarah receives the exact approved artifacts and pinned repository revision. Results enter review; acceptance requires all criteria to have independent evidence, and release requires deployment, operating checks and a rollback reference. The authenticated `/v1` API is also available through the CLI for operators and integrations.

## Verify and operate

```sh
npm test
npm run test:setup
npm run test:cli
npm run test:hermes
DELIVERY_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
  npm run evaluate:delivery
```

`npm run evaluate:setup` exercises the guided HTTP API with a disposable local Git repository and a real isolated Docker installation. It verifies service health, project registration and runtime registry access, then removes only its own test containers and volumes. It does not connect external accounts or send Slack messages. Browser visual review and a real provider OAuth/meeting acceptance remain separate checks.

The delivery harness uses real PostgreSQL, an isolated installed Hermes CLI and bridge, Git worktrees and HTTP services. Huly MCP, Slack, membership and planning responses are local fixtures; the implementation worker is deterministic. It verifies the connected workflow without sending messages to a customer channel or claiming live model/meeting acceptance. Set `HERMES_TEST_COMMAND` to a JSON argument array to select the installed Hermes executable.

Run `node scripts/evaluate-delivery.mjs --live-models` with a configured local `.env` to exercise real planning and Sarah coding in the same isolated workflow. Huly MCP, Slack and membership remain local fixtures. `python3 scripts/evaluate-sarah-live.py` runs only the isolated real-model coding smoke. Both write explicit evidence reports outside the release source tree.

Inspect `/v1/status`, `/v1/jobs` and feature records for failed jobs, pending interactions and uncertain remote outcomes. Use the same event IDs when retrying an operation. A changed requirement invalidates its affected approvals and evidence. A manual board edit requires reconciliation before execution resumes. A worker’s success statement cannot independently accept a feature.

Persist and back up workflow PostgreSQL, Hermes state, bridge receipts, coordinator journals and repository workspaces together. Exercise restore and upgrade on a separate installation before replacing the supported dependency versions. `down` preserves named volumes. See the self-hosted runbook for backup commands and compatibility information.

## Extension status and licensing

Mapped MCP boards, the Huly compatibility adapter, browser delivery, Slack and native Teams/email adapters are implemented. Optional live participation includes an authenticated PCM/WebSocket gateway, current-audience authorization and streaming speech services. Each external configuration still needs real-account acceptance. Confirmed remote speech interruption requires the compatible Attendee extension. Read [operations](OPERATIONS.md) for configuration and [capabilities and limits](STATUS.md) for acceptance boundaries.

IntentPod uses the root MIT license. Hermes retains its MIT license. The optional Attendee fork retains Elastic License 2.0 and is excluded from the IntentPod source release archive. See [third-party notices](../THIRD_PARTY_NOTICES.md) for distribution boundaries.
