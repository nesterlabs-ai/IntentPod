# Project management connections

IntentPod deploys before a project management system is configured. The core installation runs the coordinator, workflow database and member portal. Selecting Development team also runs managed Sarah/Hermes. The operator then uses the running dashboard to connect tools, link repositories and projects, configure decision roles, and invite members.

## Connections and projects

A connection identifies a remote MCP endpoint, its private authentication headers, and the tools that implement the delivery capabilities. A project uses the included Pod board or binds an external connection and native board project to a repository, communication channel and versioned approval policy. Multiple projects can share a connection; separate providers can be used in the same installation.

The included Pod board is the default for new projects. MCP is the optional external integration path. Huly is one provider option. An existing Jira or other project management deployment can be used when its MCP server exposes the required operations. The Huly foundation profile remains an explicit compatibility option for existing deployments that use provider-specific API integrations. Choosing a provider does not install a server. When a board is missing, Integrations offers a separate pinned Huly plus Huly MCP installer; its upstream setup still needs your domain, workspace and credentials.

## Operator flow

1. Run `./install.sh`, prepare the runtime, connect models and deploy the core services.
2. For the included board, go directly to **New project**, choose a name and start locally. Importing a folder, connecting Git and assigning members or approval/review roles are optional. Jira and Huly are optional. For an external board, open **Integrations → Boards** and add an existing MCP endpoint or import its HTTP `mcpServers` configuration. Credentials are write-only.
3. Discover its tools. Map task reads, creation, status updates, comments, project discovery and live access checks to the server's actual schemas. Match native result fields and workflow values. Presets are starting points; the discovered catalog is authoritative.
4. Verify the connection. Verification reads the tool catalog and project list and validates argument mappings; it does not create test tasks. A connected result does not claim a live write or a particular human's permissions were tested.
5. For an external board, open **New project**, choose **Connect an existing board through MCP**, select the connection and native project, choose new local files, import a folder or connect Git. People responsible for scope, review and release can be assigned later. Choose **Create project**; Pod uses the selected board project’s name. The coordinator registers its context, Pod creates a private knowledge inbox, and Hermes creates a separate execution board. Adding a project does not redeploy the ecosystem or dispatch an assignment.
6. Open **Members** to create scoped invitations. Configure optional capture, calendar and Slack providers in Integrations; Meetings manages capture policy and readiness. Services applies runtime changes.

The administration interface is private and requires its launch session and CSRF token. Members use the separate public `/members` portal. Infrastructure settings and provider credentials are never member inputs.

## Tool contracts

MCP standardizes tool discovery and invocation; it does not standardize Jira, Huly or any other provider's task or permission schemas. NesterAI uses explicit JSON argument templates and dot paths into native JSON results. Mapping configuration is data, never executable code. Tools outside the configured allowlist cannot be invoked by the adapter.

The live access capability must take the server-resolved member email, native project and action, and return a scoped decision for that same identity and project. A service account's ability to list a project does not establish an invited person's access. If an existing MCP server lacks a suitable permission tool or structured results, it needs a compatible tool or adapter before member delivery can be enabled. The dashboard must report that gap rather than silently switching to direct provider APIs.

Native tasks must carry the configured project identity. Creates and comments include correlation markers. Mutation receipts and read-back checks are journaled durably. An uncertain creation is reconciled using its correlation; a missing receipt does not authorize a duplicate mutation. Native revision checks protect human board changes.

Connections are stored encrypted in the coordinator's persistent directory, separately from the container-readable project registry. Back up that directory with its encryption key and workflow database. Connection endpoint, tenant and mapping identities cannot change under an existing project. Credential rotation preserves the mutation identity and journal.

## Meetings

Member-only capture confirms the logical project with the coordinator before a bot is created. Before reading or filing its transcript, ingest checks that the immutable event binding still points at the same board configuration and that the member still has access. The transcript enters the durable coordinator inbox; proposals and subsequent board changes use the project's configured MCP tools. This path does not require Huly credentials or create a Huly document.

The foundation profile's existing knowledge publishing and direct Huly APIs remain separate compatibility behavior. This change does not claim every legacy knowledge service is provider-neutral.

## Verification

Run `npm run evaluate:mcp` with a disposable PostgreSQL database available through `DELIVERY_TEST_DATABASE_URL`. The evaluation uses actual coordinator, setup HTTP, member portal and capture ingestion services with a local Jira-shaped MCP fixture. It verifies configuration after startup, board mutations through `tools/call`, scope approval, implementation handoff, capture ingestion, permission revocation and persistence across restart. Provider consent and production Jira/Huly acceptance require a real configured deployment.

Protocol reference: [MCP tools specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-06-18/server/tools.mdx). This client supports the session-based Streamable HTTP protocol revisions negotiated by its transport; it does not claim universal MCP transport or OAuth support.

## Included board and execution runtime

Pod's canonical feature record is the shared task; no duplicate Kanban store or
second agent runtime is introduced. `board.provider=pod` binds
`workspaceId=intentpod`, `projectId=ProjectBinding.id` and explicit canonical
`memberIds`. Approval, review and release identities must be current members.
Invitations intersect membership rather than granting it. Edit membership using
a new project policy revision; affected execution is invalidated and stopped.

The team portal groups these records into Planned, Ready, In progress, Needs
input, Review and Done. Actions use the coordinator's authorization checks rather
than unrestricted column dragging. Task detail retains scope/decision history,
member discussion, Sarah's structured questions and progress notes, run history,
reported tests and committed diffs. Attention items reflect the signed-in role.
The roster shows recorded assignments and capacity, separately from service health.
Hermes keeps its own execution cards beneath these stable shared tasks. External
board projects use the same member workspace while retaining canonical provider
synchronization and access checks.
