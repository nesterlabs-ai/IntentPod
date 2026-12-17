<h1 align="center">
  <img src="tools/brand/readme/readme-cover.png" width="900" alt="IntentPod. A software factory for the AI development lifecycle.">
</h1>

<p align="center">
  <strong>Explore what to build with NesterAI.</strong><br>
  It asks questions, helps your team shape the requirements, and drafts a plan.
  Once you approve it, Sarah builds the change through Hermes. Your reviewer gets the commit and its test results.
</p>

<p align="center">
  <a href="#install"><img src="tools/brand/readme/install.png" width="155" alt="Install IntentPod"></a>
  &nbsp;
  <a href="README.agents.md#install-for-an-operator"><img src="tools/brand/readme/agent-setup.png" width="181" alt="Set up with an agent"></a>
</p>

<p align="center">
  <a href="docs/README.md"><strong>Read the docs</strong></a>
</p>

<p align="center">
  macOS for a local trial · Linux for a shared installation · Node.js 22+, Git and Docker Compose<br>
  <a href="docs/STATUS.md">Alpha</a> · <a href="LICENSE">MIT license</a> · Self-hosted
</p>

<p align="center">
  <a href="#choose-what-you-need">Capabilities</a> ·
  <a href="#finish-the-guided-setup">Guided setup</a> ·
  <a href="#connect-documents-and-wikis">Documents and wikis</a> ·
  <a href="#set-up-attendee">Attendee</a> ·
  <a href="#connect-a-board-through-mcp">MCP boards</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="#get-help-and-contribute">Get help and contribute</a>
</p>

## Choose what you need

| Capability | What you get | What you connect |
|---|---|---|
| Knowledge | Shared and project knowledge bases with source-backed answers | Optional documents, wiki exports, selected GitHub content, Notion and board context |
| Meetings | Recording, notes and meeting context connected to a knowledge base or project | [Attendee](https://github.com/attendee-labs/attendee) for live recording and a dedicated invitation email |
| Development team | Planning, approvals, coding, review and independent acceptance | Local working files or an optional Git repository, and a model account. The Pod board is included |

Choose one capability or combine them. Knowledge and meetings work without a
coding project or Hermes. Development installs managed Hermes in Docker and
configures Sarah, or lets you connect an existing Hermes installation.

## Install

Use a **Mac for a local trial**, or a **Linux server for a shared team installation**.
The services run on the machine where you start setup.

1. Install **Node.js 22 or newer**, **Git**, and **Docker with Compose**.
2. Start Docker and check that `docker info` works for your user.
3. Clone this repository, open a terminal in its folder, and run:

   ```sh
   ./install.sh
   ```

4. The installer adds the `intentpod` command and opens your private local
   console. The console runs in the background, so you can close the terminal.
   Keep its link private. If prompted, open a new terminal to use the command.
5. Choose your capabilities, connect and verify your AI account, then start Pod.
   Setup prepares the application and deploys the selected services in Docker.

For a shared Linux installation, open the private setup console through an SSH tunnel and configure the member portal for your team. [Self-hosting guide](docs/SELF-HOSTING.md#install)

## Finish the guided setup

1. After the services start, open **Setup guide**. You can revisit the model connection under **AI accounts** and give the assistant a display name for Telegram.
2. Choose where your team will work. For shared knowledge or meetings, create a knowledge base and assign its readers, editors, and owners. For development, open **Coding agents** to install managed Sarah/Hermes or connect an existing runtime. Then open **New project**, name it, and choose a new local workspace, an existing folder, or a Git repository. Each project gets its own knowledge base and board.
   A local folder import copies the current files. Choose Git to keep the repository history.
3. In **Members**, invite people to their project or shared knowledge base. For development, use **Projects → Team and approval settings** to assign approvers and independent reviewers.
4. Connect the sources, recorder, and external boards your team uses. The setup console saves your progress. Team members use their invitation to open the member portal.

### Make the assistant your own

NesterAI is only the default name of the coordinating assistant. To give it your
own name, open **AI accounts → Your assistant** in setup, enter a name and choose
**Save name**. The assistant uses the new name in the
setup console, in Telegram and when it introduces itself in replies. A Telegram
bot's profile name and @username are set separately in BotFather.

You also choose the model it runs on, the boards, sources and coding runtime it
works with, and who can approve its work. IntentPod is self-hosted and
MIT-licensed, so you can adapt its prompts, skills and workflows and run it as
your team's own agent.

### Connect documents and wikis

Choose the destination first. Content added to a project is available to that project’s members. Use a shared knowledge base for material that several teams should read.

| Source | How to connect it |
|---|---|
| An existing document or wiki export | Open **Knowledge bases → Enrich knowledge** and follow the link to the team portal. Select the destination and open **Knowledge and notes → Add a source document**. Enter the title and source date, paste the page text, and choose **Compile into wiki**. |
| Notion | Open **Integrations → Notion**. Give your Notion integration read access to the pages you want to share. Enter its token and the selected page links or IDs. To include database rows, enter the Notion data source ID under **Advanced**. |
| Google Docs | Open **Integrations → Google** and add a Google Docs knowledge import. Enter the document ID and a read-only token with access to that document. Calendar sign-in is configured separately. |
| Documentation in GitHub | Open **Integrations → Git repositories**, choose **GitHub repository documents**, and enter the repository and exact Markdown or text file paths. You can select a branch or tag. |

For a connected source, select the destination and a member authorized to add knowledge, then choose **Save import**. **Sync now** starts a sync, and **Refresh status** shows import and wiki compilation progress. In the member portal, use **Ask with sources** to open the passage behind an answer. [Source import guide](docs/OPERATIONS.md#sources-memory-and-change)

### Set up Attendee

IntentPod uses [Attendee](https://github.com/attendee-labs/attendee) to join and record live meetings. If you already have a transcript, members can paste it or upload a text or Word transcript in the portal.

1. Select **Meetings** in setup and open **Integrations → Meeting recorder**. Choose local Docker for a trial, follow the server deployment guide, or connect an existing Attendee instance. For production meeting bots, use Attendee’s isolated Kubernetes deployment.
2. For a new recorder, configure recording storage, start the service, create an Attendee account and project API key, and configure transcription. In IntentPod, enter the recorder’s HTTPS address and API key. The address must be reachable from the Pod containers.
3. Register IntentPod’s public HTTPS callback in Attendee and configure its signing secret. Check the API connection, enable capture in **Meeting assistant**, and apply the settings in **Services**.
4. To record a meeting, open the member portal, select the destination, enter the meeting link, and confirm host permission. For calendar invitations, connect a dedicated Google Calendar account in **Integrations → Google**, set the invitation policy, and invite that address.

[Recorder deployment and storage](docs/SELF-HOSTING.md#service-configuration-and-optional-providers) · [Joining by meeting link](docs/MEMBER-ONBOARDING.md#meeting-links-without-google-calendar)

### Connect a board through MCP

The included Pod board works as soon as you create a development project. To use Jira, Huly, or another tracker through the Model Context Protocol (MCP):

1. Open **Integrations → Project boards**. Add your board’s HTTP MCP endpoint and authentication headers, or import its HTTP `mcpServers` configuration.
2. Discover the server’s tools. Map project discovery, member access checks, task reads and writes, status updates, and comments to the fields your server returns. Verify the connection.
3. In **New project**, choose **Connect an existing board through MCP**, select the connection and the board project, then choose the project’s working files and create the project.

To bring board content into the **knowledge wiki**, open **Project boards → Board knowledge imports** and select the linked project. Huly imports issue titles, descriptions, and states. For other MCP boards, map the read-only `listContext` tool to return project-scoped source IDs, revisions, and text. Documents and comments can be imported when the server includes them in those results. [Board setup and tool contracts](docs/PROJECT-MANAGEMENT-CONNECTIONS.md#tool-contracts)

### Work with your team

In **Projects**, select a project name to open its board. Expand **Project settings** to inspect its working files and connections. Select **New task** to propose work, or open a card to see its requirements, discussion, code changes and test results. **Needs your attention** lists questions and decisions for your role. **Agents** shows who is working on each assignment.

For a larger build, brainstorm with NesterAI in **Chat with NesterAI** in the member portal, or in Telegram, then ask it to split the design into deliverables. An authorized approver can review the plan, its acceptance checks and the requested permissions together. Sarah picks up approved tasks as their prerequisites pass independent review.

When a published company lesson matches a proposed task, scope approvers see **Suggested check** on its board card. Open the task, edit the check for this project and choose **Add acceptance check**, or skip it. Review and approve the revised task or plan separately. The task shows the independent reviewer's evidence for the delivered commit. [Share and reuse a lesson](docs/MEMBER-ONBOARDING.md#share-and-reuse-a-lesson)

The portal chat needs no Telegram or Slack. It uses the project you have open, keeps drafts and approvals identical to Telegram, and rechecks your access on every message. Sarah's questions, approval requests and progress for that project arrive in the same chat. In setup, **Open project chat** on a project card signs you in as your own member account with a one-hour invitation and opens that project's chat. Your email must be a project member, and an approver to approve from chat.

To connect a private Telegram chat, save the bot token and callback under **Integrations → Telegram**, then send `/start`. When you’re ready for project work, open your member invitation, send `/link` to the bot, confirm the code in the member portal, and use `/projects` to select your project. The included board needs a current project member and an invitation for the same email. [Telegram setup](docs/SELF-HOSTING.md#service-configuration-and-optional-providers) · [Working with project tasks](docs/MEMBER-ONBOARDING.md#work-together-on-project-tasks)

For team updates, you can also connect Slack, Teams, WhatsApp Business or email in **Integrations**. WhatsApp Business uses approved templates and opted-in recipients. [Channel configuration](docs/OPERATIONS.md#telegram-and-whatsapp-project-communication)

## Try your first workflow

Invite a member to a project or shared knowledge base. In the setup console, choose **First-use tests → Open member first-use tests**. Sign in with the invited identity and select the capability you want to try.

- **Knowledge.** Add a document, ask a question it answers, and follow the citation to the original passage.
- **Prior work.** In **Knowledge and notes**, ask the selected project a question in the conversation. If it has no answer, choose **Check previous projects** to ask every project you can open the same question. The reply leads with the accepted work that solved it and its cited reason; **See the full story** opens approvals, checks and the delivered code change in a side panel.
- **Meetings.** With the host’s permission, say the phrase shown in the portal during a meeting. Open the resulting transcript and find the phrase in the project’s knowledge base.
- **Development.** Propose the small documentation change shown in the portal. An approver reviews the plan, Sarah implements it, and an independent reviewer checks the delivered commit.

## Open IntentPod again

From any folder, run:

```sh
intentpod
```

IntentPod resumes unfinished setup. Once setup is complete, it starts any stopped
Pod services and opens your workspace. With no projects yet, open **New project**
to create your first one. Projects links to each team's board; Board, Knowledge
and Agents open the member portal, where members sign in through their invitation.

Open **Settings** to change services, integrations and members, or run
`intentpod --settings` directly. Re-running `./install.sh` also preserves your
installation and follows the same saved stage. Save form changes before leaving
the tab. Closing the installer terminal or browser leaves the console and deployed
services running. After a host restart, run `intentpod` again.

For troubleshooting, `intentpod setup status` prints the private console link.
`intentpod setup stop` and `intentpod setup restart --no-open` control only the
console. `intentpod setup --foreground` attaches it to a debugging terminal.

The configuration console (normally port 3710) manages settings, projects and
invitations. The separate team workspace (normally
[localhost:3510/members](http://127.0.0.1:3510/members)) contains the project board,
tasks and reviews. Open your scoped member invitation to sign in there.

Private installation settings remain in `.nesterai/`, the existing directory
name retained for compatibility. Keep this folder private and back up installation
state before upgrades. Teammates join through the member portal; they do not need
Docker or a local development environment.

For a remote Linux server, follow [self-hosting](docs/SELF-HOSTING.md) to forward
the private setup port over SSH and configure public member access separately.

## Get help and contribute

Install IntentPod, run a real project through it, and tell us what worked and
what didn't. Each test run helps us find gaps before more teams depend on it.

- **Report a bug or request a feature.** [Open a GitHub issue](https://github.com/nesterlabs-ai/IntentPod/issues/new)
  for each bug or request, so it can be tracked and discussed in the open. For a
  bug, include your environment, the smallest steps that reproduce it, and what
  you expected to happen. For a feature, describe the workflow it would improve.
- **Get help with setup or discuss a new feature.** Email
  [kunal@nesterlabs.com](mailto:kunal@nesterlabs.com) if setup is not working
  for you or you want to talk through a larger request.
- **Contribute.** Fixes, documentation, connectors and tests are welcome. Browse
  [open issues](https://github.com/nesterlabs-ai/IntentPod/issues) and read the
  [contributing guide](CONTRIBUTING.md) before opening a pull request.

Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md),
not in a public issue.

## Learn more

- [Documentation index](docs/README.md)
- [Architecture](docs/ARCHITECTURE.md) and [product vision](VISION.md)
- [Operations](docs/OPERATIONS.md) and [member onboarding](docs/MEMBER-ONBOARDING.md)
- [Project-board connections](docs/PROJECT-MANAGEMENT-CONNECTIONS.md)
- [Contributing](CONTRIBUTING.md) and [agent guide](README.agents.md)

## License and security

IntentPod application code uses the [MIT license](LICENSE). Dependencies retain
their own licenses. The optional Attendee extension remains under Elastic
License 2.0. Read [third-party notices](THIRD_PARTY_NOTICES.md),
[dependency review](docs/DEPENDENCY-REVIEW.md) and [security reporting](SECURITY.md).
