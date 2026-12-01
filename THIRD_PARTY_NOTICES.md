# Third party components

The NesterAI application and its new delivery integrations use the root MIT license. Dependencies and separately licensed source retain their own licenses and notices.

| Component | Distribution boundary | License record |
|---|---|---|
| Hermes Agent | Installed from a pinned upstream revision in its own managed runtime; its license remains in the image | MIT, Copyright 2025 Nous Research; [license copy](licenses/HERMES-LICENSE.txt) |
| [Attendee](https://github.com/attendee-labs/attendee) (upstream meeting recorder) and its fork | Optional, separately installed meeting infrastructure; server source excluded from the NesterAI source release archive; optional integration patch in integrations/attendee is also ELv2 | Elastic License 2.0, [license copy](licenses/ATTENDEE-LICENSE.txt) |
| Space/Huly and Huly MCP | Connected external services; their server source is not bundled in the NesterAI source release | Consult each selected server distribution and version |
| PostgreSQL and runtime base images | Separate container images referenced by deployment configuration | Consult the image distributions and their included notices |
| npm and Python dependencies | Installed using the committed lockfile or the pinned Hermes distribution | Each installed dependency retains its own package license and notices |
| Lucide info icon | Pinned 0.468.0 info.svg bundled with the setup interface | ISC, with Feather MIT portions; [license copy](licenses/LUCIDE-LICENSE.txt) |
| Plus Jakarta Sans | Legacy self-hosted font asset | SIL Open Font License 1.1; [copyright and license](tools/brand/public/OFL.txt) |
| Instrument Sans 5.3.0 (Fontsource build) | Shared self-hosted text and heading font for the setup console and member portal | SIL Open Font License 1.1. [Font source](https://github.com/Instrument/instrument-sans) and [bundled license](tools/brand/public/Instrument-Sans-OFL.txt) |
| IBM Plex Mono 5.3.0 (Fontsource build) | Shared self-hosted label and code font for the setup console and member portal | SIL Open Font License 1.1. [Font source](https://github.com/IBM/plex) and [bundled license](tools/brand/public/IBM-Plex-Mono-OFL.txt) |
| DM Sans | Legacy self-hosted font asset | SIL Open Font License 1.1. [Font source](https://github.com/google/fonts/tree/main/ofl/dmsans) and [bundled license](tools/brand/public/DM-Sans-OFL.txt) |
| Inter 4.1 | Legacy self-hosted font asset | SIL Open Font License 1.1. [Upstream release](https://github.com/rsms/inter/releases/tag/v4.1) and [bundled license](tools/brand/public/Inter-OFL.txt) |

The setup and member interfaces use IntentPod's original wordmark and favicon, with the existing Nester Labs visual palette. These brand assets identify the project; the application license does not grant trademark rights or imply endorsement of third-party distributions.

Attendee’s local license includes restrictions on offering its functionality as a hosted or managed service. Installing a connector does not change that license. Elastic describes the license’s restrictions in its [official FAQ](https://www.elastic.co/licensing/elastic-license/faq). The NesterAI MIT license does not relicense Attendee.

The release tooling excludes private operational documentation, knowledge bases, environment files, repository history and the Attendee source tree. The generated manifest identifies the actual files included in a local source release candidate. Publication and platform-specific integration acceptance are separate from building that candidate.
