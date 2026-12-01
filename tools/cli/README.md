# IntentPod

`intentpod` is one distribution containing the IntentPod operator interface, coordinator, member portal, integrations and deployment sources. Its `intentpod` command installs and operates IntentPod with NesterAI, Sarah and managed Hermes.

Use Node.js 22 or newer, Git and Docker Compose. The npm package is not yet
published; these commands apply after publication:

```sh
npx intentpod
# Or install the command once:
npm install --global intentpod
intentpod
intentpod --version
```

Setup checks the host, connects models and deploys core services. The running dashboard manages board MCP integrations, projects, members and optional meetings. Huly, Jira and Slack accounts are not required to start core. When Development team is selected, managed Hermes and Sarah are installed during deployment; a personal Hermes installation is preserved.

The npm package includes its complete sanitized source distribution. Before setup, the native launcher verifies the bundled release manifest, hashes, file modes and paths, then atomically materializes the source under `~/.nesterai/source/<version>-<buildId>`. Dependencies, builds and Docker contexts use this persistent copy, never the global installation or temporary npx cache. Clearing an npm cache does not remove an installation's sources. The launcher does not fetch a Git repository to obtain its runtime.

Published-package commands use `~/.nesterai` by default, independent of the working directory. `--config DIR` or `NESTERAI_CONFIG_DIR` selects another installation. Source-checkout commands retain the relative `.nesterai` default. Re-running preserves configuration, repositories and runtime state. Separate release builds keep separate source copies. A changed or missing managed source is refused without overwriting it. Generated dependency directories, build output and compiler caches are allowed; their contents are governed by the release's lockfile and build process.

`--source /path/to/intentpod` or `NESTERAI_SOURCE_ROOT` explicitly selects an existing external source distribution. Otherwise a published package needs no `--source`. Use a new installation directory or restore original managed files if the integrity check reports a local modification; create a separate source checkout when developing changes.

Run `./install.sh` once from a source checkout to register the user command. Then
run `intentpod` from any folder. Unfinished setup resumes at its saved stage;
completed setup starts stopped services and opens Projects, or Knowledge bases
without development. **Settings**, or `intentpod --settings`, returns to service
configuration. Board, Knowledge and Agents open the member portal and retain its
member sign-in and access checks.

Use `--no-open` to copy the private local link yourself and `--port PORT` to choose
the console listener. For a remote Docker host, run the command there and forward
its loopback port over SSH. The console runs in the background; the installer
exits and the terminal may close. `intentpod setup status` prints its link,
`setup stop` stops only that console, and `setup restart` reopens it with saved
configuration. `intentpod setup --foreground` attaches a debugging session.
After a host reboot, run `intentpod` again.

New development projects can start with just a name. Pod prepares persistent local
files and Git history. Import a local folder or connect an existing Git repository
when needed; GitHub is optional. The project screen shows the working folder and
lets you connect a remote later without uploading or publishing code.

`intentpod help` lists project registration, member invitations, transcript submission, status and authenticated API commands. Deployment sources include `docs/SELF-HOSTING.md`, contributor instructions, the MIT license and third-party notices. Attendee remains a separately installed and licensed optional capture provider.

The `nesterai` command remains a compatible alias. Read the
[human guide](../../README.md) or [agent guide](../../README.agents.md) for the
source installation and current verification boundaries.
