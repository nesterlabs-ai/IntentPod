# Runtime dependency review

Reviewed 1 November 2026 against successful online npm advisory responses and the installed dependency tree. Rechecked 12 November 2026 after implementation-gap closure: the online production audit still reports 39 moderate package findings and zero high/critical findings.

The identified high-severity runtime findings were patched without changing the pinned LangGraph or Huly SDK versions. The coordinator image now installs only its execution and coordination dependencies. The optional foundation still contains a documented moderate advisory in the legacy Huly rendering dependency tree.

## Observed results

| Scope | Before | After |
|---|---|---|
| Complete workspace production dependencies | 43 package findings: 39 moderate, 4 high, 0 critical | 39 moderate, 0 high, 0 critical |
| Original coordinator runtime image | 42 package findings: 39 moderate, 3 high, 0 critical | Replaced by the scoped image below |
| Scoped coordinator runtime image | Included unused Huly/rendering dependencies before isolation | Successful online scoped runtime audit: 0 findings |
| Scoped Slack connector runtime image | Included unused Huly/rendering dependencies before isolation | Successful online scoped runtime audit: 0 findings |

Counts are package findings, including propagated dependency findings. The 39 remaining moderate entries derive from one upstream Tiptap advisory; they are not 39 independent vulnerabilities.

Audit results require a successful advisory-registry response. A failed DNS request or an offline run without cached advisory records does not establish that dependencies are clear. npm documents its registry-backed audit behavior in the [npm audit reference](https://docs.npmjs.com/cli/v11/commands/npm-audit/).

## Patched dependencies

| Package | Previous version | Locked version | Runtime path and reason |
|---|---|---|---|
| `undici` | 7.29.1 | 7.30.1 | `@nester/core` long-wait HTTP dispatcher, used by answering and the Slack answering client. Patches the reported response-processing denial-of-service finding and other advisories in the online report. |
| `markdown-it` | 14.3.0 | 14.3.3 | Huly SDK Markdown conversion, including meeting document writes. Patches quadratic parsing behavior that can affect server-side conversion. |
| `prosemirror-view` | 1.42.2 | 1.42.9 | Huly/Tiptap rendering dependencies. Removes the reported paste-handling XSS finding while retaining the supported major version. Its required `prosemirror-model` patch update is 1.25.12. |
| `zod` | 4.4.3 | 4.6.7 | The existing answering LangGraph dependency tree. Patches the oversized-collection validation finding. |

The patched floors are documented in the [undici advisory](https://github.com/advisories/GHSA-xjj6-f33q-929c), [Markdown advisory](https://github.com/advisories/GHSA-gfr2-rv44-r23c), [ProseMirror advisory](https://github.com/advisories/GHSA-c8x8-7fp4-3x9w) and [Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). The locked versions meet or exceed those floors within their existing major versions.

`@langchain/langgraph` remains **1.4.12**, `@langchain/core` remains **1.2.9**, and `@hcengineering/api-client` remains **0.7.423**. Zod 4.6.7 satisfies the graph’s declared `^3.25.32 || ^4.2.0` range and LangChain core’s `^3.25.76 || ^4` range. The Markdown and ProseMirror updates also satisfy the existing Huly/Tiptap dependency ranges. Root overrides retain the reviewed renderer and Zod versions; the core package pins undici directly.

The local npm 11.9 installation did not initially refresh already locked workspace transitives when overrides were added. A targeted update of the three affected transitive package names, followed by lock/tree verification, installed the reviewed versions. A clean Node 22 image installation then verified the lockfile used by the runtime build.

## Coordinator dependency isolation

The coordinator depends on delivery contracts, PostgreSQL workflow storage, board MCP transport, communication adapters and the Hermes client. It does not use the foundation’s Huly SDK, LangGraph, rendering libraries or long-wait undici dispatcher.

Its Docker build now scopes installation and production pruning to `@nester/coordinator` and excludes the workspace root. The runtime copies only its five required shared workspaces. A build assertion rejects accidental inclusion of the Huly SDK, LangGraph or undici.

The actual runtime image was checked for successful imports of the coordinator engine, adapter wiring and PostgreSQL store. It retained the PostgreSQL driver and excluded Huly, LangGraph, undici, Vitest and Vite. A successful online audit of that image’s production coordinator workspace returned zero findings. Development tools used during the build are removed before the runtime stage; production audit results do not characterize the development dependency tree.

The Slack connector now uses the same scoped install/prune approach, retaining only core, transcript, communication and delivery workspaces plus their required PostgreSQL and patched undici dependencies. Its actual container started the HTTP service, passed `/health`, retained UID 10002 and writable `/repo/.data`, and returned zero findings in an online production audit. Huly, LangGraph and build tools were absent. Both scoped images force a complete TypeScript dependency rebuild before pruning, so cached build metadata cannot skip that verification.

## Remaining Huly advisory

The foundation’s pinned Huly SDK pulls Tiptap 2.27.2. Its `@tiptap/core` dependency is affected by [GHSA-cp6q-959q-f8rh](https://github.com/advisories/GHSA-cp6q-959q-f8rh), involving prototype-derived attributes in DOM serialization. The published patched version is 3.30.4. The online npm report did not offer a compatible fix for the pinned Huly dependency chain.

Forcing Tiptap 3 into the Huly SDK would cross a major-version boundary without proving markup/schema compatibility. That replacement was not applied. The dependency remains present in foundation components that use the SDK, and the advisory remains open. Its presence must not be reported as a clean foundation audit or dismissed solely because these services run on Node.

The follow-up is a compatible Huly SDK upgrade or a reviewed upstream-fix backport, followed by markup round-trip, membership, real server and document/issue regression checks. Keep that change separate from the coordinator-only MCP integration.

## Verification

- Successful online production audit after the lockfile update: zero high or critical findings, with the documented 39 moderate package findings remaining.
- Actual Huly SDK Markdown-to-collaborative-markup conversion with a heading, Hindi text, checklist, table and source link passed using the patched renderer dependencies.
- The existing core long-wait HTTP check and answering architecture/routing checks passed. The architecture check retained the required LangGraph pin.
- An isolated patched-dependency smoke exercised LangGraph state transitions with a memory checkpoint, bounded Zod validation and Markdown link rendering.
- The coordinator image completed a clean Node 22 install/build/prune, passed the dependency exclusion assertion, loaded its actual runtime modules and returned zero findings from an online scoped production audit.
- The Slack connector image passed a forced Node 22 TypeScript rebuild, dependency exclusion checks, actual nonroot service startup/health and online scoped production audit with zero findings.
- Rebuilt meeting-ingest and answering/backfill images were audited online as actual artifacts. Both contained the patched renderer/transport packages and reported 39 moderate, zero high and zero critical findings; the answering image also contained patched Zod 4.6.7.

Reproduce the production audit with `npm audit --omit=dev --json`. Use `npm ls --omit=dev --all` to inspect installed paths, and audit the built coordinator image with `npm audit --omit=dev --workspace @nester/coordinator --include-workspace-root=false --json`. Preserve JSON results even when npm exits nonzero for the documented moderate findings. Advisory counts can change after this review date; rerun the online checks for a release.

## V3 recheck — 12 November 2026

A successful fresh production npm advisory response after adding the live meeting
websocket dependency reports 39 moderate, zero high and zero critical findings.
The remaining propagated Huly/Tiptap advisory above is unchanged. This is a dated
registry result, not a guarantee about future advisories.
