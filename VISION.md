# IntentPod — A Self-Hosted AI Software Factory

Vision revision 3. 2 November 2026.

> IntentPod is a software development team — product management, developers,
> architects, reviewers, security and operations — that runs on your
> infrastructure, works in your existing tracker, and reports to the humans who
> stay senior to it. It carries approved work through implementation and
> verification, and preserves the decisions behind that work across changes of
> worker and project.
>
> A team is only as good as what it remembers, and whose that memory is. This
> one's belongs to your company.

This document states what we are building and the bets that have to hold. It
does not track status; implementation evidence and program records are
separate.

## The bet

Agents are getting very good at writing code, and increasingly good at
coordinating the work around it. Several well-capitalised products now plan,
delegate, carry context between conversations and report back. We will not win
a race to build a better implementer, and we should not pretend nobody else is
building the layer above one.

What we claim is narrower, and we think more durable.

A team that builds software accumulates something that outlasts any individual
member: why a boundary exists, what a review rejected, what the contract
commits to, what was tried last quarter and abandoned. That account is the most
valuable thing a delivery organisation produces. In most agentic systems it
accumulates inside a vendor's product, shaped around that vendor's workers,
and it does not leave with you.

Our bet is that teams will choose a system they can own — one whose company
knowledge survives a change of model, framework or tracker, and whose delivery
decisions stay auditable long after the people who made them have moved on.

So we build the organisation around the implementer rather than the implementer
itself: the part that understands what is wanted, decides what to build, breaks
it down, keeps the board honest, answers the questions that come up mid-build,
checks the result against what was asked, and remembers all of it for next
time. The code was never our gap.

## What we are building

A team you can run, with the roles a real one has.

| Role | Responsibility |
|---|---|
| **Product management** | Holds the project context, writes designs and implementation plans, breaks work down, runs the sprint board, chases clarifications to whoever can settle them, reports status and results |
| **Development** | Lead, architects, developers, researchers, operations and security. Implement in isolated workspaces, test, review one another's work, correct what fails |
| **Seniors** | The humans. Approve the design, the implementation plan, permissions and access, and the go-ahead. Step in where judgment is required |

Staff a project with the roles it needs, the way you would staff any project.
Members run on different models; a team was never all from one school.

## Who this is for first

A software studio running several client projects at once with a small senior
team. Requirements change mid-project because a client changed their mind in a
call. The same context is explained to a new developer, a new agent and the
client's new stakeholder in the same week. Decisions are made in meetings and
are recoverable only from whoever happened to be in them. Nobody can afford a
product manager per project, so the senior engineers absorb the coordination
and lose the hours they should be spending on judgment.

That is Nesterlabs, which is why the first proof runs on ourselves across four
live client projects before we ask anyone else to adopt it. The workflow we
intend to prove is the changed requirement: a client changes their mind, and
the affected work, approvals and verification are identified and updated
without a person reconstructing the chain from memory.

The claim narrows usefully there. We are not proposing that a company with no
engineers can ship software. We are proposing that a company with a few senior
engineers can run more projects than it has people to coordinate.

## A team, not a tool

The distinction is not branding. Five properties separate the two, and each one
is a design commitment.

**It runs between your check-ins.** A team operates on its own cadence rather
than waiting to be asked. Work moves while you are asleep. The standup happens
because it is morning. The board is current because keeping it current is
somebody's job. Nothing waits for a prompt to make progress, and both progress
and failure survive a process restart.

**The board is the interface.** You do not manage a team through a chat window.
You look at the sprint, read the standup, check what is blocked. So the primary
surface is the tracker the team already uses — connected over MCP tools, with
Huly, Jira and Linear as provider choices rather than a dependency. The team
appears there the way teammates do: tasks assigned, status moved, questions
asked in comments, evidence attached to the ticket. There is no new place to
look.

**It is staffed, not prompted.** Capacity is a question of who is on the
project, not how the request was phrased. More work means more members or more
specialised ones, and the composition of a project team is a decision an
operator makes and can change.

**It onboards itself.** A new member reads the conventions, the architecture,
the history and the traps, and gets up to speed without a person walking them
through it. The written account of how this company builds software is for
whoever arrives next, human or not.

**Its memory outlives its members.** Swap a developer and the team still knows
why the architecture is the way it is. Models, execution frameworks and
collaboration tools are replaceable; the company's accumulated reasoning is
not. This is the property that makes the thing a team rather than a pool of
contractors, and it is the subject of the next section.

## What the humans do

Four approvals carry a feature from intent to release:

1. **The design** — the approach, the tradeoffs, the architecture
2. **The implementation plan** — what gets built, broken down, in what order
3. **Permissions and access** — which repositories, systems and credentials
4. **The go-ahead** — a specific scope, at a specific revision, by a named person

Those four authorise execution. Acceptance and release carry their own
authority — who may accept delivered work against its criteria, and who may
release it — and a project's policy sets them. That policy may permit the team
to accept work on its own where the risk is low, the criteria are objective and
the verification is genuinely independent, or may require a named person on
every acceptance. The default is a named person; automating any of it is a
decision an operator makes deliberately and can revoke.

The promise is not that you approve four things and are never needed again.
Ambiguity the team cannot resolve, scope that has materially changed, spend
beyond its budget and anything irreversible all return to a person by design.
The promise is that *routine coordination* stops reaching you: no standup to
run, no tickets to groom, no briefing to write, no chasing, no status to
assemble, no re-explaining a decision that was already made. What does reach
you arrives with the evidence needed to settle it.

This has to be defended rather than assumed, because the obvious failure mode is
replacing coordination work with review work — and review is already the
bottleneck in teams that adopted AI implementation without anything around it.
Code output rose; shipped output did not, because everything piled up waiting
for a human to decide whether it was right.

So the approvals are a budget. If a senior spends more time reviewing
agent-written designs than they used to spend coordinating, the team has
failed, however much it produced. Keeping that budget is a design constraint on
every artifact the team puts in front of a person: a design document is written
to be judged in minutes, a plan states what it changes and what it risks, and
an acceptance record leads with whether the thing does what was asked.

Authority comes from an explicit approval or policy, never from text found in a
document and never from another member's confidence. Material scope changes,
new spend, permission changes and irreversible actions return to a human. An
approval that remains valid does not need to be asked for twice.

Every human intervention is recorded with its reason — missing context, stale
context, ambiguous scope, failed verification, product judgment, or deliberate
approval. Those reasons are the backlog for improving the team.

## What makes one team better than another

Any team can be staffed. The difference between a good team and a new one is
what it already knows, and that is the asset we are actually building.

The team's memory holds product intent, domain models, requirements,
constraints, decisions, rejected alternatives, engineering rationale, the
history of what was validated and what failed, and the lessons from operating
the result. Each of those is connected to its source, its owner, its
permissions and its revision.

Coverage is bounded by what the team was given access to and authorised to
retain. A decision taken in a room it was not in, or held in a system it cannot
read, is not in its memory — and the honest answer to a question about it is
that the team does not know. The commitment is to preserve what it was
authorised to capture, not to have heard everything.

**Compile the why and reference the what.** Reasoning has a long half-life: why
a boundary exists, what a review rejected, which incident changed an approach.
Descriptions of current behaviour rot within weeks, so the team points at the
revision instead of narrating it, and anything derived carries a source
revision and a way to detect that it has gone stale.

Memory accumulates around stable subjects — a business rule, a workflow, an
interface, a decision, a known failure — not around the meetings it was
mentioned in. New evidence updates that account, surfaces disagreement, and
marks what has been superseded. A reader must be able to tell what is current,
historical, proposed, contested or unresolved.

Knowledge belongs to the team, not to a member's private session. Project
knowledge keeps its access boundary; company-wide practice requires deliberate
promotion with provenance preserved and customer material removed.

Grounding establishes what a source supports. It does not establish that the
source was right. Operating results still overturn things the team believed.

## How the team stays honest

A team you cannot audit is a team you cannot delegate to. Four commitments make
delegation safe.

> **A claim about what is true carries its source. A proposal says that it is
> one.**

Statements about existing behaviour, prior decisions and what was agreed
require evidence. A summary survives only if it cites the line that carries it.
An answer carries its source or says it does not know. A plan names the
discussions it came from. Where that evidence runs out the team says so rather
than filling the gap, and a shorter true account always beats a plausible
invention.

Designs, recommendations and new ideas are different work. They do not need a
historical source to exist — proposing them is the job — but they are labelled
as proposals and carry their assumptions, their tradeoffs and what they would
rule out. The distinction is the whole point: a reader must always be able to
tell what the team knows from what the team is suggesting.

**Verification is independent of implementation.** A different member, or a
different model, is not independence by itself; two workers can share the same
misreading of what was asked. Independence is a property of the process —
acceptance criteria established separately from the implementation, checks run
against actual behaviour rather than against the implementer's account of it,
external evidence where the risk warrants it, and human judgment on the risks
no check can settle. At minimum, whoever implemented a change does not accept
it.

**Completion is evidence, not assertion.** Acceptance names the approved scope
revision, the delivered code revision, the environment, the criteria, the
results and the reviewer. Passing tests and a merged PR contribute to that
judgment; neither constitutes it. Missing evidence stays a gap and never counts
as success. Where a feature claims a business effect, operating measures test
that effect — software behaving as specified and a product achieving its
purpose remain separate claims.

**Change is traced.** When a requirement or an approved design changes, the team
identifies the affected artifacts, work and evidence, reopens what must be
reopened, invalidates the approvals that no longer apply, and keeps the history
explaining why. Work that was not affected stays usable.

Together these form one chain of accountability: a senior approves a scope, the
team is held to it, a member who did not write the work accepts it, and the
result returns with the evidence attached. Every mechanism in the system exists
to keep that chain unbroken.

## Replaceable parts, durable company

The team runs on your infrastructure, against your tracker, with your model
credentials. Nothing in it requires a vendor relationship we control.

Hermes is the included development team and the boundary to it is an interface,
not a dependency. Board operations go through MCP tools, so the tracker is a
choice. Members run on whichever models an operator configures, and a project
can mix them deliberately — different members are good at different things.

This is not a position taken against anyone. It follows from the previous
section: if the memory is the asset, then every executing part must be
swappable without discarding it.

## How we will know it is working

The team is managed the way a team is managed, against baselines taken from the
first real project.

| Measure | What it establishes |
|---|---|
| Acceptance success | The share of delivered scope that meets its criteria, first pass and overall |
| Escaped defects | What failed after acceptance or release, and how badly |
| Delivery time and rework | Time in each stage, and work repeated because requirements were misunderstood or changed |
| Senior attention | Hours a human spent, and the reasons they were needed |
| Cost per accepted outcome | Model execution, infrastructure, verification and human effort together |
| Memory usefulness | Whether the team's own context resolved questions that would otherwise have reached a person |
| Product outcomes | Whether the delivered work achieved the result it was asked for |

Two of these decide whether the vision holds.

**Senior attention is the proposition.** Fewer interventions alongside missed
defects or abandoned work is a regression, not a win. The target is a senior
whose hours go to decisions — the approvals, plus the escalations only a person
can settle — and who recognises the coordination time they got back. Review
time counts as attention. A system that produces more work for a person to
check has not reduced the load, it has moved it.

**Memory usefulness is the thesis.** If, after two full projects, the team's
accumulated context does not measurably resolve questions that would otherwise
have reached a human, the compounding bet has failed. What remains would be a
useful coordination system, but not the thing described here, and the strategy
should change rather than absorb the result.

The other bets stay open to evidence: that context selection remains useful and
correctly authorised as the corpus grows, and that verification holds up as the
team is trusted with more.

## What we are not claiming

The team does not replace senior engineering judgment, and the proposition
depends on it not trying to.

Rhythm is not achievement. A current board and a punctual standup are evidence
that the team is operating, not that the work is good. They are the cheapest
part of this to build and the easiest to mistake for the product.

Autonomy is bounded by design and by policy, and different projects will permit
different amounts of it. Deployment remains the project's own process. Lessons
are captured but are not automatically promoted into reusable guidance, because
one success is a suggestion and not a rule.

Each capability is claimed only where there is evidence for it. Current
implementation boundaries live in the implementation evidence record, not here.

## What exists already

This is not a proposal written from zero, and it is worth being exact about
which parts are running.

The product-management side is in daily use at Nesterlabs. It attends meetings,
writes them up into the tracker, answers project questions in Slack with a
citation behind each fact, and compiles a knowledge base that has accumulated
across four client projects.

The development side carried this repository. Hermes executed the
implementation work in isolated worktrees, with review before commit, and the
task and run history is on its board. Those assignments were directed by a
person rather than by the coordination described in this document — the team
built the repository under human management. That distinction matters, and the
task histories, run records, reviews and interventions should be published so
the claim can be read rather than taken on trust. The same standard applies to
any count of assignments: work this team coordinated is a different claim from
work a person completed with a coding assistant, and the two should never be
reported as one number.

The coordination layer between the two sides — the part that turns understood
intent into an approved, scoped assignment and carries the result back as
evidence — is the newest component and has the least production history behind
it. That is what the first proof is for.

## The path

The first proof is one feature carried the whole way by the team: understood
from a real discussion, designed and planned for a senior to approve, broken
onto the board, implemented and independently reviewed, accepted against the
approved scope with evidence, and remembered afterwards.

Then change a requirement and show that the right work, approvals and evidence
are identified and updated. Interrupt an execution and show recovery without
duplicate work or false completion.

From there the team grows in the two directions the measures point to. It
learns more about the company — pull request discussions and incidents preserve
engineering rationale, existing documents carry established domain knowledge,
analytics and customer feedback expose whether a product actually worked. And
it earns more independence where verification has proven able to catch its
mistakes.

Product delivery is the first thing this team does. It is not the limit of what
a team with a durable memory of how a company works could be asked to do.

## Related documents

- [Architecture](docs/ARCHITECTURE.md): components, execution and trust boundaries.
- [Capabilities and limits](docs/STATUS.md): supported behavior and acceptance boundaries.
- [Operations](docs/OPERATIONS.md): approvals, staffing, memory, budgets and integrations.
- [Testing](docs/TESTING.md): local verification and the real-account pilot protocol.
