# Sarah and Hermes execution

The default self-hosted setup installs Hermes and configures Sarah automatically. The managed image includes the Hermes gateway, execution bridge, Git, Node/npm and the Python dependencies selected from the pinned Hermes lockfile. It does not depend on a pre-existing machine-wide Hermes installation.

Hermes source revision: `fa83af3f9a42790730b8966ff67e7d9fb627899f` from [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent/tree/fa83af3f9a42790730b8966ff67e7d9fb627899f). The Docker build fetches and verifies that exact revision before installing frozen dependencies. Review compatibility tests before changing the pin.

## Execution boundary

The coordinator uses `@nester/execution-hermes`. It sends approved assignments to the bridge using an installation token. The bridge validates the registered project, profile, repository and execution budget, prepares a separate Git worktree from the approved base, and invokes Hermes through argv-based kanban CLI commands.

The bridge maintains its own durable SQLite mapping and operation ledger. It never writes the Hermes kanban database directly. Cross-process locking protects the inspected CLI’s non-atomic create deduplication, and a correlation marker permits recovery after a remote create succeeds but its response is lost. Recovery searches archived tasks as well as active tasks.

`setup.py` initializes a dedicated Hermes home and Sarah profile. A repeated invocation preserves existing model configuration, credentials, skills and task state. The managed image uses installation-owned named volumes for Hermes state and the bridge ledger. Repository mounts use the configured host UID/GID.

The managed runtime has access to the repositories mounted into that installation. Its worktrees isolate concurrent changes; they are not a filesystem security boundary between mutually untrusted projects. Use separate installations and repository mounts for projects that require stronger execution isolation.

## Protocol

All `/v1` endpoints require `Authorization: Bearer <HERMES_BRIDGE_TOKEN>`. Public `/health` returns process liveness without configuration details.

| Endpoint | Behavior |
|---|---|
| `GET /v1/setup` | Read-only compatibility check: `{schemaVersion:1,runtime:"hermes",prepareProject:true}`. Requires the bridge token and creates no tasks or boards. |
| `GET /v1/projects/{id}/base` | Resolve the configured local base branch to an immutable commit before scope approval. It does not fetch or accept a caller-supplied branch. |
| `POST /v1/assignments` | Submit the shared `Assignment` contract; repeated identity returns the original receipt, while changed payload is rejected. |
| `GET /v1/assignments/{id}` | Find/reconcile a known assignment, including archived task mappings. |
| `GET /v1/assignments/{id}/status?taskId=...` | Read task/run evidence, questions and confirmed control state. |
| `POST /v1/assignments/{id}/answer` | Add an idempotent clarification answer and unblock the task when applicable. |
| `POST /v1/assignments/{id}/review` | Persist review feedback and reopen a review card for bounded correction. |
| `POST /v1/assignments/{id}/control` | Request pause, resume or cancellation. |

Sarah uses the installed `nesterai-delivery` skill. Setup replaces an installed copy of the skill only when it exactly matches an earlier shipped version, so local edits are kept. Results may include up to 10 `decisions` (`topic`, `tried`, `chosen`, `reason`); the bridge drops a malformed list instead of failing the delivery, and NesterAI uses decisions only as evidence for lead-reviewed company lessons. Its questions use `NESTERAI_QUESTION:` JSON. Its implementation handoff calls `kanban_request_review` with `nesterai_result` metadata, retaining the review state needed for correction. A done card cannot be reopened through the inspected CLI and therefore returns an explicit unsupported-state error. Review feedback does not silently create replacement work.

The managed image disables the pinned Hermes legacy terminal nudge through its supported `HERMES_KANBAN_STOP_NUDGE=0` setting: that guard recognizes complete/block but omits the review handoff. Hermes still detects invalid worker termination through its task protocol and retry limits. Existing-Hermes operators should check the installed version’s review-stop behavior when enabling this integration.

Completion evidence must identify a commit present in the project repository. Old result metadata is suppressed while correction is queued or running. Independent product acceptance remains the coordinator’s responsibility.

Stopping a running worker requires Linux `/proc` provenance and a matching task-scoped process group. The bridge blocks future dispatch, requests termination only for the verified worker group, and confirms that execution ended. Missing process identity or an unsupported review/triage control state returns `pending` or `unknown`; neither is reported as successful cancellation. Queued work can be paused without a worker process.

## Configuration

`NESTERAI_PROJECTS_FILE` contains shared project bindings, as an array or `{ "projects": [...] }`. Execution requires `repository.workspacePath` to reference a mounted repository and `execution.profile` to match the requested profile. The default managed profile is `sarah`.

Bridge environment:

- `HERMES_HOME`: dedicated runtime state directory.
- `HERMES_BRIDGE_STATE`: separate durable bridge ledger directory.
- `HERMES_BRIDGE_TOKEN` or `HERMES_BRIDGE_TOKEN_FILE`: token of at least 32 characters.
- `HERMES_BRIDGE_HOST` and `HERMES_BRIDGE_PORT`: default `127.0.0.1:3400`; Compose uses the private container network.
- `HERMES_BRIDGE_COMMAND`: optional JSON argv for an existing Hermes executable. It is operator configuration, never a request-supplied command.

The existing-Hermes path runs `bridge.py` alongside the selected runtime, points it at its own project registry and bridge state, and configures the coordinator with that authenticated bridge URL. It does not modify the user’s global Hermes configuration.

### Custom model endpoints

Set `SARAH_BASE_URL` to persist the endpoint as Hermes `model.base_url` in newly initialized root and Sarah configurations. The pinned Hermes resolver no longer reads `OPENAI_BASE_URL` directly. Setup accepts that variable as a compatibility fallback only for `SARAH_PROVIDER=custom` or `auto`; a stray endpoint variable does not redirect a native OpenAI/Anthropic profile.

For example, a DeepSeek installation can use `SARAH_PROVIDER=custom`, `SARAH_MODEL=deepseek-chat`, `SARAH_BASE_URL=https://api.deepseek.com/v1` and its own `DEEPSEEK_API_KEY`. Hermes selects the credential for the configured provider host. Setup never copies a generic OpenAI key into another provider’s credential field. Existing configuration files are preserved on repeated setup; change an existing profile’s model configuration explicitly when migrating its provider.

## Verification

```sh
python3 integrations/hermes/tests/run_tests.py
python3 integrations/hermes/tests/run_tests.py --hermes-command '["hermes"]'
npm test --workspace @nester/execution-hermes
```

The first command tests the subprocess and HTTP boundary using a local CLI fixture. The second additionally creates an isolated temporary Hermes home and Git repository and exercises actual CLI submission, archival recovery and review correction without model calls. Linux tests also verify task-scoped worker termination.
