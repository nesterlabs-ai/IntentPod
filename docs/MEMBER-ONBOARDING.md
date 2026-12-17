# Member onboarding

For meetings or knowledge without development, first create a **Knowledge base** in the
operator dashboard. Add each email as reader, editor or owner; at least one owner
is required. Then use **Members** to invite those same identities to the knowledge base.
A private invitation opens a session; current knowledge-base membership authorizes every
protected read and write. Readers can read and ask questions. Editors and owners
can add documents and submit meetings. Operators change or revoke knowledge-base access
from **Knowledge bases** without needing a tracker or repository.

Choose a name and add each member with an email and Owner, Editor or Reader role.
Pod generates a permanent reference ID automatically; it is visible under Advanced
and stays the same when the name changes. Info icons explain the fields and roles.


The installation operator deploys IntentPod and configures shared applications once. A teammate joins through a private browser invitation. Members do not install Docker, create Slack apps, enter Google Cloud credentials, or receive installation secrets.

## Operator setup

Run `./install.sh` or `npm run setup`. Complete **Welcome / preflight → Models → Deploy**, then use the running dashboard. Core starts the coordinator, managed Hermes/Sarah and member portal without Huly, Jira, Slack, Google Calendar or a linked project. In **Integrations**, connect an existing compatible board MCP server and verify its live access mapping. In **Projects**, select a discovered board project and connect its repository, then choose **Connect project**. Pod prepares its knowledge inbox and separate Hermes Kanban board without running a model. No redeployment is required for project registration.

Link a repository and board project. Browser delivery uses the member portal. Configure accountable people with identities such as `member:owner@example.com`; these policy entries grant decision roles only after that person also passes the selected board connection’s current project membership check. Existing versioned project policies are preserved. Changing the installation profile does not automatically rewrite an existing project's Slack identities or policy.

Set the public member portal origin to an HTTPS address your teammates can reach. Route `/members` and `/api/member` to the member portal, which binds to host loopback on port 3510 by default. Setup chooses an available port for new installations. Keep `/api/operator` and the administrative setup server private. The public origin is explicit; unrecognized Host and Origin values are rejected. TLS termination and provider account registration remain infrastructure operator responsibilities.

After deployment and project registration, open **Members** and use the **Member invitations and requests** panel. Enter the person's email, select configured projects, and create an invitation. Copy the private invitation link to the intended person. NesterAI does not automatically send email or Slack messages during setup. The link is shown once; its secret is hashed in storage and exchanged once for a private browser session.

The CLI provides the same operator actions:

```sh
node tools/cli/intentpod.mjs member invite \
  --email teammate@example.com --projects pilot --expires-hours 72
node tools/cli/intentpod.mjs member list
node tools/cli/intentpod.mjs member revoke --id INVITATION_ID
```

An invitation expiry limits when the link can be accepted. Accepted membership continues until revoked; browser sessions have their own expiry. Accepting a new invitation for an email that already has an active member signs in as that same member, so chat history, connections and roles carry over; it adds the new invitation's projects as a separate grant. Revoking an invitation invalidates the sessions it opened and removes only the projects it granted; a member with no unrevoked invitation loses access. Keep private invitations confidential: possession of an unused invitation authenticates the member for the email selected by the operator, including that member's existing chat history.

As the operator, use **Open project chat** on a project card in setup to reach that project's chat as your own member account. Setup asks for your member email once, creates a one-hour invitation for that project and opens it in a new tab. Because a new invitation continues the existing member, this never creates a second account. The email must be a current member of the project, and an approver to approve work from chat.

## Member journey

1. Open the invitation in a browser and join the installation.
2. Select a project. The portal intersects the invitation's project scope with current board membership on every protected action. If membership cannot be verified, project data remains unavailable; connection requests and onboarding remain usable.
3. Paste or upload a text transcript to the selected project. The server supplies the member identity and a stable event ID. Planning proposes work; it does not approve execution.
4. Follow proposals and progress in the portal. A configured scope approver can approve or reject the current scope. Browser approval uses the same coordinator policy and current membership checks as other channels.
5. Optionally connect Slack or a personal Google calendar. Neither is required for browser delivery.

Google sign-in can restore an existing invited account after logout or session expiry, using only identity permissions. It does not register new accounts or request calendar access. When shared Google sign-in is not configured, the operator can issue a new private invitation. Reissuing project scopes should include revocation of superseded invitations.

## Pending provider approval

Members can record a connection request and continue using permitted browser features. A saved IntentPod request is a local review record, not evidence that Slack or Google received or approved a request. The interface distinguishes native provider authorization links, pending review and verified connections.

An operator may allow a named member to attempt Slack installation. That expiring capability allows an OAuth attempt only; it does not grant Slack administrator rights, project approval roles, or a broader project scope. The provider still decides whether installation is permitted. Only a verified callback for the configured workspace can produce a staged shared connection. The operator must apply that connection and redeploy before the shared services use it. Event delivery must then be verified with Slack. Expiring or rotating Slack bot installations are rejected until the shared connector supports token rotation; browser delivery remains available.

Google organization policies can prevent sign-in or calendar consent. Those restrictions are reported and preserved as pending work. IntentPod does not bypass them or automatically request organization-wide delegation.

## Optional personal calendar

Configure the shared Google OAuth client ID and secret once in the operator's optional member settings. Register both callback URLs shown there:

- `/api/member/auth/google/callback` for identity-only sign-in.
- `/api/member/calendar/callback` for optional calendar access.

Members authorize their own invited email address with read-only primary-calendar event access. The portal lists upcoming events and permitted meeting links. It omits attendee lists and full event descriptions. Attendance requires selecting an event, selecting an authorized project, and explicitly confirming host permission.

Personal calendars never enter the installation's automatic dedicated-calendar scheduler. Connecting an account or viewing an event does not schedule attendance. A selected future event supplies its verified start time for a scheduled bot request.

## Meeting links without Google Calendar

In Integrations → Attendee, connect the API and configure the signed public webhook. Then review readiness and enable meeting capture in Meetings, and apply settings from Services. This adds the optional `meetings` Compose profile to core (or an existing workspace), using `MEMBER_MEETINGS_ONLY=true`. It runs capture without Slack or the legacy Slack-dependent backfill. Attendee remains a separately installed and licensed capture provider.

Members can paste a supported HTTPS Zoom, Meet, or Teams meeting link and confirm host permission. Before creating a bot, the portal calls the authenticated ingestion boundary to confirm the explicit project choice. Ingestion checks live membership and the configured project registry, then records an immutable member/event binding. A title match alone cannot file an unconfirmed member meeting into a project. A failed preflight can be retried; an uncertain remote creation is reconciled by its stable identity before any further mutation. Admission, recording and transcription still depend on the meeting provider and host policy.

If a dedicated invitation calendar is already configured and enabled, its actual invitation email appears in the member portal. Setup does not create a mailbox.

## Persistence and verification

Back up the `member-data` volume together with the installation configuration, project bindings and workflow database. The portal stores provider credentials encrypted with its persistent encryption key. Preserve both the state file and key. Browser sessions and invitations are revocable; member responses never contain shared provider or operator credentials. Run one portal writer per state directory.

```sh
npm run test:member
npm run test:setup
npm run evaluate:members
npm run evaluate:setup
```

The member evaluation includes a two-project example. One project publishes an
invoice rounding lesson. Another adds a check for fractional cents before
approving its export. The report in `.data/evidence/member-onboarding.json`
records both sets of checks and the simulated review evidence. Lesson drafting,
implementation and review use fixtures.

The member evaluation uses real PostgreSQL, coordinator and portal services with local membership, board, implementation and capture fixtures. The deployment evaluation uses a disposable Docker installation. Neither sends customer Slack messages or claims live Google consent or meeting acceptance. Provider policies are described in [Slack's installation documentation](https://slack.com/help/articles/202035138-Add-apps-to-your-Slack-workspace) and [Google's OAuth documentation](https://developers.google.com/identity/protocols/oauth2/web-server).


## Work together on project tasks

Select your project, then use **Project board** to propose work or open a task.
Your operator can use the included board without Jira or Huly. A project invitation
and current project membership are both required. **Needs your attention** shows
questions and decisions for your current role; **Agents** shows recorded assignments
and blockers. Open a task to review requirements, approval history, shared discussion,
execution attempts, code changes and test reports. Publishing is a separate decision.
Comments do not approve work or change requirements. A comment during active work
also reaches that Hermes task; answer structured clarifications through their answer
form. On Telegram, use `/status` and **Add a shared task comment**; review the preview
before confirming publication to project members. Private brainstorming is not
published automatically.

### Share and reuse a lesson

1. In **Knowledge and notes → Company lessons**, a scope approver can choose
   **Allow sharing** if the project permits it. A release approver reviews each
   draft and chooses **Publish to company**. Only the reviewed wording and
   project count appear in another project's suggestions.
2. On the next project's board, open a card marked **Suggested check**. For a
   multi-task plan, **Review and build** also links to the suggestion. Any
   project can use a published lesson, including one that keeps its own work private.
3. As a scope approver, turn the suggestion into a testable requirement. For
   example, if an invoice importer once dropped rows, ask for a comparison of
   every row in both scanned and digital invoices. Choose **Add acceptance check**
   to revise the proposal. **Skip** leaves the requirements unchanged.
4. Review the revised checks and approve the task or plan. Sarah receives the
   approved check. An independent reviewer must supply passing evidence for it
   on the delivered commit. Reopen the card to see the reviewer, commit and evidence.

Stopping sharing removes unsupported lessons from future suggestions. A check
already added to another project remains part of that project's requirements.

### From a Telegram brief to a build

1. In your private conversation, ask NesterAI to propose a design and break it into deliverables. Review the tasks, dependencies, acceptance checks and requested build permissions.
2. If you have approval authority, **Approve design and start build** creates a card for each deliverable and authorizes the reviewed plan. If you saved the cards for later, use `/status` and **Approve design and build** to resume. Each card shows its Hermes task ID.
3. Open a card to see its phase, prerequisites, discussion and recorded runs. Sarah can pick up the next task when its prerequisites pass independent acceptance and capacity is available.
4. If Sarah asks a question, enter your answer and confirm it. Use `/status` to check when work resumes. If an AI reply times out, send **continue** to retry your last request. When the approved execution time expires, request a revised plan.
