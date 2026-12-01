# Conversational evaluation corpus v1

This synthetic corpus evaluates the configured production intent planner, not a
stored candidate. It covers semantic paraphrases, compound social-plus-work
turns, safety, typed capabilities, portfolio taxonomy, corrections, pronoun
follow-ups, numbered clarification resolution, and deliberate silence for
human-to-human thread messages. It also covers trusted current-date utility
answers in a real conversational follow-up. Run it with `npm run evaluate:live` in an environment containing the
same model configuration used by the answering service.

The live command makes real provider calls and can incur cost. Release evidence
must record the model identifier, corpus version, date, and emitted metrics.
It also fails when planner p95 exceeds 15 seconds by default; set
`LIVE_EVAL_PLANNER_P95_MS` only to an explicitly approved end-to-end budget.
One synthetic grounded-synthesis call must also complete through the primary
model rather than its safe extractive fallback, within
`LIVE_EVAL_PRIMARY_SYNTHESIS_MAX_MS` (the configured primary call timeout by
default). Accuracy without both latency gates is not production-readiness evidence.
