# Live meeting participation

Optional meeting participation connects verified speakers and the current meeting
audience to source-backed answers. It is disabled until the installation supplies
bindings, provider credentials and current project authority. Read
[operations](../../docs/OPERATIONS.md#live-meetings-and-customers) for configuration.

## Normalized transcript input

`MeetingParticipant` accepts invited meeting bindings and two trusted callbacks:
`resolveSpeaker` verifies the speaker's stable provider identity, and
`authorizeAudience` checks the complete current audience. Authorization happens
before retrieval and before output. Final utterances addressing NesterAI trigger
turns; bot speech, old events and unbound projects are ignored or rejected.

`createMeetingParticipantService` exposes `POST /v1/transcript`,
`POST /v1/interrupt` and `POST /v1/stop`. Requests need a bearer credential and
`X-Nester-Timestamp`/`X-Nester-Signature`, produced by `signMeetingStreamEvent`.
The signature binds time, POST route and raw body; routes cannot share signatures.

## Live audio gateway

`LiveAudioGateway` accepts bounded signed WebSocket bindings from
`signAudioBinding`. It validates per-participant PCM frames and streams configured
speech recognition/TTS through Deepgram. `AttendeeAudienceAuthority` reads the
complete join/leave history and verifies current project access. Unknown speakers,
partial scans, guests without access and revoked membership stop disclosure.

Audience changes are checked during speech on a bounded one-second cadence.
Speech-start barge-in cancels local generation. The compatible
[Attendee extension](../../integrations/attendee/README.md) acknowledges remote
playback stop using a matching request ID. Missing acknowledgment remains
`unknown`; aborted local HTTP/audio generation does not prove remote silence.

## Persistence and acceptance

Persist `journalDirectory`. Event receipts suppress duplicate replies after
restart, operator stops persist and uncertain output is never automatically
repeated. Live provider registrations, actual meeting attendance/audio, current
identity mappings and measured recording/latency acceptance remain installation
work. Local HTTP/WebSocket fixtures establish implementation behavior only.
