# Reference deployment

Use [self-hosting](../../docs/SELF-HOSTING.md) for guided installation and
[operations](../../docs/OPERATIONS.md) for policy and integration configuration.
Run `./install.sh` from the repository root. Core deploys before optional board,
channel and meeting connections are added through the dashboard.

| Profile | Services |
|---|---|
| Default | PostgreSQL, Hermes gateway/bridge, coordinator and member portal |
| `models` | Private subscription model gateway |
| `isolation` | Trusted private-worker supervisor |
| `participation` | Authorized live meeting gateway |
| `foundation` | Meeting ingestion, Slack, answering and knowledge authority |

The setup CLI chooses installation-specific Compose names and host ports, writes
absolute bind paths and initializes private credentials. Project repositories
must use the owning host user's UID/GID. Containers mount only generated runtime
project metadata, never the operator's full configuration directory. The bridge,
coordinator, supervisor and member portal have separate internal tokens.

PostgreSQL and Hermes/bridge volumes retain durable state. Optional foundation
volumes retain source checkpoints and compiled knowledge. Back up these together
with the private installation configuration and repository refs. Avoid
`docker compose down --volumes` during an ordinary upgrade.

The `compose.existing-hermes.yml` override connects an explicitly configured
external bridge instead of the managed Hermes service. Attendee and tracker
servers are separately installed services; this stack connects to them.

`Dockerfile.verify` supplies Node 22, Git and Python for the clean public-source
test. `npm run verify:readiness` uses it alongside disposable PostgreSQL and the
pinned Hermes runtime. See [testing](../../docs/TESTING.md).
