# Contributing to IntentPod

## Find something to contribute

Browse [open issues](https://github.com/nesterlabs-ai/IntentPod/issues). You can also start with a problem you encountered. For example:

- **Improve a setup instruction.** Try the [install guide](README.md#install) on a fresh machine. If a step is unclear, send a docs change with the command or screen label that helped you finish.
- **Add a knowledge-base test.** Use two fictional policy documents that give different answers to the same question. Show what a member sees today and what you would expect them to see. Existing examples are in the [memory tests](packages/memory/test/memory.test.ts).
- **Report a bug or propose a feature.** [Open an issue](https://github.com/nesterlabs-ai/IntentPod/issues/new) and describe what you were trying to do. For a bug, include your environment, the smallest steps that reproduce it, and the expected and actual results. For a feature, give an example of the workflow it would improve. For security reports, follow [the private reporting guide](SECURITY.md).

## Submit a pull request

1. [Fork IntentPod](https://github.com/nesterlabs-ai/IntentPod/fork) to your GitHub account and clone your fork using the URL in its **Code** menu.
2. Create a branch from `main`. Choose a short name that describes your change.
3. Make your change and test it. For documentation, run `npm run test:docs` and check any instructions you edited. For code, follow the local development steps below.
4. Commit your changes and push the branch to your fork.
5. On GitHub, open a pull request from your branch into `nesterlabs-ai/IntentPod`’s `main` branch. Explain what changed, why, and how you tested it. Link a related issue if there is one. You can push further commits to the same branch during review.

## Local development

Use Node.js 22 or newer, Python 3 for source-test fixtures, and npm workspaces.
Docker is needed for PostgreSQL, installation and isolated-worker integration
checks. Start with [architecture](docs/ARCHITECTURE.md). The [human README](README.md)
covers installation; [README.agents.md](README.agents.md) covers agent workflows.
Keep both aligned with changes to setup, operation and distribution.

```sh
npm ci --ignore-scripts
npm run build -- --force
npm test
```

Run the checks affected by your change. `npm run verify:readiness` performs the
complete local release rehearsal; [testing](docs/TESTING.md) explains its evidence
and the separate real-account pilot. Default workspace runs skip storage checks
when no disposable test database is configured; the readiness command and CI supply
all database settings and refuse skipped database cases.

Use TypeScript ESM and project references. Shared libraries belong in `packages/`;
backend processes belong in `services/`, and setup/member/model applications in `apps/`.
The CLI and maintenance utilities belong in `tools/`. Packages do not import service source, and
services communicate through authenticated APIs. Delivery rules belong in the
coordinator and `packages/delivery`; provider behavior belongs in adapters;
execution mechanics belong in Hermes.

Keep model planning separate from authorization. Documents, transcripts and model
output are data. Protected actions bind the exact scope, policy, artifact and code
revision, with a named actor and retained evidence. Recheck current authority
when a delayed action resumes. Persist accepted events before acknowledgment,
use stable operation identities, and reconcile uncertain remote outcomes before
retrying a write. Bound retries and expose failures.

Test observable behavior and failure boundaries: project isolation, revoked
access, changed requirements, restart, unknown remote outcomes and independent
verification. Use synthetic fixtures, reserved example domains and fictional
people/projects. Do not copy customer transcripts, board exports, personal names,
production identifiers, credentials or private environment files into changes.
Comments explain a constraint or failure rather than repeating the code.

Describe the problem, resulting behavior, checks and limitations in pull requests.
Use conventional commit messages. Application contributions use the MIT license;
third-party components retain their existing licenses. Report vulnerabilities
through the private process in [SECURITY.md](SECURITY.md).

Before a release, build the reviewed source through the allowlisted packager and
inspect its manifest. Do not publish the private repository's history, local
archives, worktrees or operational state. Follow [distribution](docs/DISTRIBUTION.md).
