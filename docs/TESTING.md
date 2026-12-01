# Test IntentPod

The package is `intentpod`; its command is `intentpod`. Local verification
uses synthetic projects. Real-account acceptance and publishing have separate
records, so a passing rehearsal cannot be mistaken for a completed client pilot.

## Reproduce the complete local rehearsal

Use Node.js 22+, Git, Python 3, a running Docker engine with Compose, and network access
for locked npm/Python dependencies and container images. From a source checkout:

```sh
npm ci --ignore-scripts
npm run verify:readiness
```

The command creates its own PostgreSQL container with a random loopback port,
passes all three database test settings, and removes that container afterwards.
It removes inherited integration/model credentials from its subprocess
environment. It uses disposable installations and fixture endpoints; it does
not invoke paid models, contact client channels, publish packages or migrate
production knowledge. It builds a pinned Hermes image; Docker may retain this
image and build cache for subsequent runs. Allow sufficient disk space for the
Hermes runtime and Node dependency installations.
The cold Linux test image explicitly installs Git and Python for repository
fixtures and Word archive generation. Python is a source-test prerequisite;
the installed application's managed Hermes runtime supplies its own Python.

Each run gets an empty directory under `.data/readiness/`. An explicit directory
is supported, and existing evidence is never overwritten:

```sh
npm run verify:readiness -- --output .data/readiness/pod-candidate-1
```

The required checks are:

| Check | Evidence |
|---|---|
| Forced build and workspace suite | Every PostgreSQL workflow, knowledge and Slack custody case runs; skipped database cases fail readiness. |
| Browser, CLI, model gateway and distribution | Authentication, revocation, runtime custody, exported workflow commands, archive privacy and byte reproducibility. |
| V3 HTTP lifecycle | Four exact-revision approvals, staffing, budget, restart, independent acceptance, release, changed requirements and revoked access. |
| Generic MCP and members | Real local HTTP services and PostgreSQL with fixture providers; encrypted mappings, task writes, meeting capture and member revocation. |
| Guided Docker installation | Fresh core deploy, service health, durable project registry, portal restart and invitation revocation. |
| Independent capabilities | Meetings only, knowledge only, both, full development, then disabling development; real containers and member HTTP, compiled wiki pages/jobs, owner curation, retained sources/sessions, restart and revoked membership. |
| Private execution and installed Hermes | Filesystem/egress/credential isolation, independent checks/evaluation, real CLI submission, review, timeout and recovery. |
| Production npm audit | A successful registry response with zero high/critical findings; moderate findings remain visible in the report. |
| Frozen package and installer | `intentpod` tarball, source/build hashes, global/npm-exec setup, cache removal, resumed configuration and real preparation. |
| Clean Node 22/Linux public source | Dependency install, forced build, application/interface suites and HTTP lifecycle evaluations from the actual export. |

`readiness.json` is the local result; `public-evidence.json` contains the same
bounded status, counts, artifact hashes and synthetic lifecycle history without
local paths, configuration or raw logs. Review that file before attaching it to
a public release. All raw logs and installer/provider reports stay private.
The published evidence must identify its exact source build ID and tarball
SHA-256. Rebuild and repeat verification whenever the candidate's source changes.

An audit finding is not erased by a passing test. The optional legacy Huly
foundation currently retains the documented moderate Tiptap advisory; see
[dependency review](DEPENDENCY-REVIEW.md). The MCP-only coordinator avoids that
dependency. A full Tiptap major-version replacement requires separate Huly
compatibility acceptance.

## Exercise the wiki before connecting live sources

In a knowledge space, add a policy saying refunds require a receipt, then another
source saying processing takes seven days. Both should appear on the same topic
without a dispute when the configured model identifies that subject. An enterprise
exception should remain distinct from the general rule. Add a conflicting duration:
the precise conflicting claims should become contested and leave factual answers
until an owner reviews them. Related pages should link to retained evidence;
inferred business relationships must retain their proposed label.

Use the page revision controls to rename a section. Refresh and restart the Pod:
the organization and revision should persist. A stale edit must be rejected. A
layout restore must fail if it would drop current evidence or restore withdrawn
facts. Withdraw one source with an owner account and verify the remaining account
still works. Revoke the reader and confirm pages, answers and mutation routes deny
access. Test a temporary model failure: source compilation should remain visible,
retry after recovery and produce one current page revision.

Automated coverage includes a PostgreSQL restart and two competing runtimes,
source changes during model work, bounded extraction/layout calls, the 101st fact,
fabricated evidence/link rejection, pending-source withdrawal, retention cleanup,
role checks and member-session identity binding. These use synthetic model
transports; repeat semantic topic grouping and conflict detection with the actual
model configured during guided setup.

## Test the frozen package before npm publication

Use the tarball path printed by the successful rehearsal, replacing the example
below with that exact file. Use a dedicated configuration directory:

```sh
npm exec --yes --package /absolute/path/intentpod-0.1.0.tgz -- \
  intentpod setup --config .nesterai/pilot --no-open
```

Open the printed local setup URL. Configure models, deploy core, then connect
the disposable project-management MCP through Integrations. Credentials go
through the private setup interface. The core deploy does not establish that
a board, channel, model account or meeting account has passed live acceptance.

## Real-account pilot

Choose a disposable repository/branch, native board project, authorized channel,
one small feature, a named senior approver and a different acceptance reviewer.
Record provider versions, model IDs, the package build ID, and expected spend.
Start through the browser with observation/proposal review. Enable execution
only after the intended project and actor permissions have been verified.

For the V3 proof, configure four approvals, explicit staffing and capacity,
private container execution and metered API-backed model credentials. Existing
projects retain their old policy until explicitly migrated. Independent checks
must be prepared outside worker control and bound by digest; see
[private execution and acceptance](OPERATIONS.md#private-workers-and-independent-acceptance).
Start with human acceptance and separate release authority. Use a disposable
release environment with a working rollback path.

| Step | Pass condition and retained evidence |
|---|---|
| Establish the baseline | Save project metrics before work. Record senior coordination/review minutes, current questions and expected delivery result. |
| Capture real intent | An authorized discussion or transcript creates source-backed proposals on the selected board. Customer/project boundaries are preserved. |
| Review four approvals | Design, plan, access and go-ahead name the exact scope/artifact/policy revisions. Premature and obsolete approvals cannot dispatch. |
| Execute and clarify | One approved assignment reaches the configured member/model. A real question is resolved with retained evidence or reaches the accountable person. |
| Review and accept | A different reviewer runs separately prepared criteria against the exact delivered commit and environment. Missing evidence blocks acceptance. |
| Release | The authorized release records that commit, deployment, operating checks and rollback. Acceptance alone never grants release authority. |
| Change one requirement | Affected work/approvals/acceptance reopen; an unrelated feature remains usable. Re-approval refers to the new revision. |
| Interrupt and recover | Restart coordinator/bridge during a task or uncertain write. Preserve task/assignment identities; no duplicate work or false completion. |
| Revoke access | Remove a pilot actor's board access; retained knowledge and pending protected actions become unavailable. |
| Measure and remember | Save attention, rework, cost, defects and outcome evidence; ask a follow-up that requires the retained decision. Include failed outcomes. |

Repeat the memory/attention measurement over two complete projects before
claiming the V3 compounding-memory thesis. Test Slack, Teams, email and live
meetings separately for each provider configuration actually advertised.
Meeting testing includes a long recording, duplicate webhook, worker restart,
audience change and confirmed interruption when the compatible Attendee
extension is enabled. That extension remains separately licensed.

Keep raw board/run histories private. For public proof, prepare a reviewed
account with source/scope/code revisions, approvals, task/assignment transitions,
independent criteria, corrections, interventions and failures. Remove customer
content, actor identities, tokens and internal URLs. Label each record as
synthetic rehearsal or real pilot. Human-directed coding assignments must be
reported separately from work coordinated by NesterAI.

## Release handoff

A successful local run makes a candidate testable; the real pilot record supplies
live acceptance. The reviewed sanitized archive supplies the new public Git
history. Do not expose this private repository/history. Verify the destination
repository, npm scope ownership, trusted publisher, protected `npm` environment
and matching tag before enabling publication. The workflow now requires both
source/package verification and actual isolated Hermes checks. Follow
[distribution](DISTRIBUTION.md#enable-a-public-release) for the final handoff.
