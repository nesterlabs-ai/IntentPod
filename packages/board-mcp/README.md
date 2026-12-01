# Board access through MCP

`GenericMcpBoardAdapter` connects configured Streamable HTTP MCP tools to the shared delivery contract. Huly is optional. Provider operations go through `tools/call`; the adapter never calls Jira, Linear or another board's native HTTP API.

```ts
const board = new GenericMcpBoardAdapter(connection, {
  journal: new FileMutationJournal('/var/lib/nesterai/board-connection'),
  resolveActorEmail: (actorId) => resolveVerifiedActorEmail(actorId)
})
const projects = await board.listProjects()
```

`GenericMcpConnection` contains `id`, `name`, `endpoint`, optional private `headers`, optional `allowInsecureHttp`/`timeoutMs`/integer `revision`, a complete native `stateMap`, and `mapping`. `mapping.tools` configures `getTask`, `createTask`, `updateTask`, `addComment`, `checkAccess`, `listProjects`, and optional `findTasks`/`listComments`. Each tool uses `{name, arguments, resultPath?, pagination?}`. Arguments are JSON trees with `{{projectId}}`, `{{workspaceId}}`, `{{taskId}}`, `{{email}}`, `{{action}}`, `{{title}}`, `{{description}}`, `{{state}}`, `{{correlationId}}`, `{{scopeHash}}`, `{{body}}`, `{{expectedRevision}}`, `{{cursor}}` or `{{limit}}` placeholders. Exact placeholders preserve primitive types; embedded placeholders produce text. There is no executable mapping code. Prefer structured native filter arguments over interpolating a provider query language.

Result fields use safe dot paths, including numeric array components. `mapping.task` requires `id`, native `projectId`, complete plain-text `title`/`description`, and `state`; optional fields are `workspaceId`, `revision`, `url` and `correlationId`. `mapping.project` requires `id`/`name`, with optional `workspaceId`/`identifier`. Generic mappings see the provider's structured JSON unchanged, including a native `result` property. `resultPath` selects a task, receipt or array from that JSON; pagination's `nextCursorPath` is relative to the original JSON before selection. Paginated terminal cursors should be explicit `null` or empty text. Saturated or nonconverging scans fail visibly.

Native issue-key-only tools are supported: get/update/comment/comment-list arguments need `taskId` plus the corresponding state or body, without a redundant project argument. The adapter reads and verifies the returned task's native project before updates or comments. Task creation, permission checks and reconciliation searches still require explicit project context.

Permission mappings require `mapping.access = {allowed, email, projectId, workspaceId?, action?}`. The configured tool must accept the server-resolved human email, project and action, and return an explicit boolean permission with that exact email/project echoed. Arrays, missing fields, mismatched identities and failed requests deny access. Permission results are never cached. A connector that exposes no compatible permission tool requires an MCP wrapper; endpoint authentication alone is insufficient. Application roles remain the coordinator's responsibility.

`validateGenericMcpConnection` validates and clones a full configuration. `discoverGenericMcpTools` supports transport-only drafts. `probeGenericMcpConnection` discovers projects and checks representative rendered arguments against native tool schemas without invoking mutation tools. The probe validates all configured workflow states and delivery actions. It does not establish a live user's permission or prove a real write. Unsupported JSON-schema assertions fail closed. A particular Jira MCP is usable only when its exposed tools and result shapes satisfy the configured contract; no universal plug-and-play compatibility is claimed.

Project bindings retain the provider name and physical IDs and add `board.connectionId`. Returned `BoardTask.projectId` is always the logical NesterAI project. Creation and comments carry correlation markers; the durable journal blocks duplicate sends after unknown outcomes. Optional search/comment tools reconcile receipts by reading their exact scope and correlation. Comments without a listing capability need mapped native receipt fields `body`, `taskId` and `projectId`. Update operations check the current revision, pass it to the provider when mapped, verify the resulting state and reject stale replay after a human changes it. Native integer revision guards remain integers at the MCP boundary. Atomic compare-and-set is available only when the configured server tool actually enforces that argument.

The complete nested Jira-shaped example is `genericFixtureConnection` in [the HTTP boundary tests](test/generic-board.test.ts). Tests exercise initialized sessions, SSE, schema compatibility, project/workspace isolation, revoked permissions, numeric revisions, restart reconciliation and lost mutation receipts using a real local MCP HTTP endpoint.

## Huly compatibility adapter

`HulyMcpBoardAdapter` implements the shared delivery `BoardAdapter`. It uses the existing hosted Huly MCP endpoint with separate endpoint-gate and Huly-account credentials on every request. It supports the initialized/session HTTP protocols used by the pinned Huly deployment, JSON and SSE responses, native tools and schema-discovered proxy invocation.

```ts
const board = new HulyMcpBoardAdapter({
  endpoint: 'https://space.example/mcp',
  hulyUrl: 'https://space.example',
  workspace: 'team',
  endpointToken: credentials.endpointToken,
  accountToken: credentials.hulyToken,
  stateMap: { awaiting_approval: 'Backlog', running: 'In Progress', accepted: 'Done' },
  mutationJournalDirectory: '/var/lib/nesterai/board-mutations'
}, currentAuthority, {
  resolveProjectIdentifier: async (project) => verifiedIdentifierFor(project.board.projectId)
})
```

The status names must match the target project's actual workflow. Unsupported state mappings fail explicitly. `BoardTask.projectId` is the logical NesterAI project ID, while `BoardTask.id` uses Huly's stable `issueId`. Keep the stable physical project ID in `ProjectBinding.board.projectId` for membership checks. The pinned issue tools look up their `project` argument by human identifier, so resolve that ID to its current identifier through the authority service's `POST /v1/projects` before calling MCP. Both the stable ID and that verified identifier are accepted when checking the returned issue's physical project.

`fromEnv(env, authority, {resolveProjectIdentifier})` reads `HULY_MCP_URL`, `HULY_URL`, `HULY_WORKSPACE`, `HULY_MCP_TOKEN`, `HULY_TOKEN`, optional `HULY_STATE_MAP` JSON and `HULY_MCP_JOURNAL_DIRECTORY`. `HULY_PROJECT_IDENTIFIERS` is an optional operator-owned JSON mapping for integrations without an authority resolver; it must be reconciled when project identifiers change. Plain HTTP requires explicit `HULY_MCP_ALLOW_HTTP=true` for a trusted internal endpoint. There are no Nesterlabs endpoint defaults.

## Authorization

Supply `currentAuthority({project, actorId, action})` to check the acting human's current project access. Missing or failed authority returns false. The endpoint gate token and automation account's successful MCP connection do not establish a human's authority.

`createHttpBoardAuthority` connects to the existing knowledge-authority service's authenticated `POST /v1/membership`. Resolve actor IDs to verified email addresses and, when the board uses display keys, resolve them to the stable Huly object IDs returned by that service. Approver, reviewer and release roles remain the coordinator's responsibility. No membership result is cached by this package.

## Recovery and limitations

Task creation and comment appends carry a plain-text correlation marker. A durable mutation journal refuses to repeat an unresolved remote write. When a response is lost, the adapter searches supported list/filter results and full task/comment content before adopting a remote receipt. Replaying a completed state update after a human changed the status raises a conflict.

Persist the journal directory with the coordinator's state. An unreadable record blocks duplicate writes. An unresolved operation without a remote receipt requires inspection; deleting its journal to retry can create duplicate work. Creation recovery narrows by the approved title using the pinned tool's escaped SQL title filter, then verifies the exact title, scope hash and operation marker through full issue reads. This supports a small feature inside a large unrelated backlog. A concurrent human rename can leave an uncertain create unresolved; the adapter refuses to create another task in that case.

The published server caps ordinary list results at 200 and offers no pagination cursor. A saturated matching scan is an explicit error; general polling of a project at that bound is unavailable until a supported complete change feed or filter strategy exists. Full-text search is never a correctness dependency. In particular, `descriptionSearch` maps to Huly fulltext `$search` and is not used for recovery.

Huly's ordinary `update_issue` operation has no verified atomic compare-and-set guarantee. The adapter checks the expected revision before writing and verifies the result afterward; this does not remove the race with a concurrent human edit. Native sprint operations, cross-project moves and deletion are outside the adapter's exposed write surface. Dependencies and approved artifacts are retained in the task description; native relation synchronization is not implemented here.

`pollChanges` returns an overlap cursor that callers must persist only after taking durable custody of all returned changes. The local HTTP tests cover JSON/SSE, identity headers, task/comment/status writes, restart replay, uncertain delivery, revision conflicts, incomplete scans and membership revocation. They do not establish acceptance against a particular live Space deployment.

## Pinned compatibility evidence

`test/pinned-huly-055.test.ts` follows the published [`@firfi/huly-mcp@0.55.0` tarball](https://registry.npmjs.org/@firfi/huly-mcp/-/huly-mcp-0.55.0.tgz), npm SHA-1 `7108d5bc5e466b9f19438610b2b32badcd4f5023`. The inspected source modules are `src/domain/schemas/{issues,issues-results,comments,documents,shared}.ts`, `src/huly/operations/{issues-read,issues-shared,comments,projects}.ts` and `src/mcp/{tool-responses,proxy-tools}.ts` as bundled in `dist/index.cjs`.

That source establishes native `{structuredContent:{result:...}}` envelopes, proxy `{toolName,result}` envelopes, raw issue/comment arrays, summary rows without descriptions, stable `issueId`, human issue-project references, comment `issueIdentifier` arguments, flat document results and the strict 200-item cap. Fixtures also exercise a 500-item unrelated backlog, fulltext-disabled recovery, moved issues, and unchanged scope contents after a comment updates the provider timestamp.
