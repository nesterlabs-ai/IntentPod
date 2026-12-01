# Golden evaluation corpus v1

These fixtures are wholly synthetic and were written for this repository. They
are not copied from Huly, Slack, Zoom, customer meetings, production logs, or
credential files. Names, meeting identifiers, text, and dates are fictional.

Timestamp semantics are absolute ISO-8601 instants with an explicit `Z` or
numeric offset. Utterance timestamps represent occurrence time, not transcript
delivery time. Evidence IDs deterministically bind source, stable meeting id,
zero-based utterance index, and normalized occurrence instant.

Run `npm run evaluate`. A fixture stores expected labels and a recorded model
response, never a pre-filled candidate answer. The command sends that response
through the production `MeetingSummarizer` validation/grounding boundary, derives
the candidate and evidence links from the returned typed analysis, then scores
it. This catches changes that bypass or weaken the runtime grounding code; the
old harness merely compared one JSON field with another in the same file.

This is an offline regression gate, not evidence that a currently configured
model is intelligent. `npm run evaluate:live` evaluates the configured provider
against the separate conversational corpus. It requires model credentials and
is a deployment/release gate. Never copy expected labels into a model response
to make either gate pass. Corpus, recorded output, or threshold changes require
review and a new version when semantics change.
