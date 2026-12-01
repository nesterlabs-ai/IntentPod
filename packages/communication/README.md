# Delivery communication adapters

The adapters implement `CommunicationAdapter.send(message)` and preserve the canonical project, feature, scope hash and interaction ID. The coordinator owns authorization, approvals and workflow decisions.

## Slack

`SlackCommunicationAdapter` delivers approval buttons, clarification buttons/modals and progress messages through the Slack Web API. It writes a receipt before returning. Keep `receiptDirectory` on persistent storage. Stable client message IDs and metadata support receipt lookup after a lost HTTP response. Missing history permissions or an unresolved prior send fail explicitly instead of posting another message. Definitive rejection, including HTTP 429, is retryable.

`fromEnv` uses `SLACK_BOT_TOKEN`, `SLACK_TEAM_ID`, optional `SLACK_BASE_URL` and `SLACK_COORDINATOR_RECEIPTS_DIRECTORY`. Internal test endpoints require explicit `SLACK_ALLOW_HTTP=true`. Slack needs `chat:write` for messages and the appropriate conversation-history scope for recovery; user-email membership resolution additionally needs the relevant user-profile/email scopes.

After the existing connector verifies Slack's signature over the raw request, call `parseSlackDeliveryInteraction(payload, {teamId})`. The parser checks the workspace, channel, bounded metadata and expiry. It returns `approve`, `reject`, `open_clarification` or `clarification`. For `open_clarification`, call `adapter.openClarification(result)` promptly to consume Slack's short-lived trigger. Submit the resulting modal answer to the coordinator with the verified actor ID.

The coordinator must recheck the current scope, project membership, permitted responder and interaction receipt, and deduplicate the incoming event before resuming work. Metadata in a Slack button is correlation data, not authority.

## Native Teams and email

`TeamsBotCommunicationAdapter` validates Microsoft JWTs, application audience,
tenant/team/conversation and directory identity. `GraphEmailCommunicationAdapter`
uses explicit Microsoft Graph mailbox routes, subscription validation and
recipient/scope/expiry-bound decision tokens. Receipts remain durable across
retries; source text and display names do not grant authority. The coordinator
selects these adapters only when their native routes and credentials are configured.
See [operations](../../docs/OPERATIONS.md#native-teams-and-email) for the fields,
callbacks and real-account acceptance boundary.

## Optional Teams and email relays

`TeamsRelayCommunicationAdapter` and `EmailRelayCommunicationAdapter` are disabled unless `enabled: true` is explicitly configured. They connect to a configured HTTPS relay with a bearer token and a separate signing secret. They do not directly register a Microsoft bot, validate Microsoft JWTs, operate SMTP or authenticate raw email From headers.

The Teams relay route names a tenant, team and conversation. Its outbound message contains a Teams activity and an Adaptive Card. The email route names a configured sender and recipient list; its outbound message contains a subject, body and canonical correlation headers. Delivery content cannot choose a new destination.

A relay implementing this wire contract must:

1. Authenticate to the actual Teams or mail provider and deliver only configured destinations.
2. Accept `POST /deliveries` with `{v:1, provider, organizationId, fingerprint, delivery, destination, message}` and `Idempotency-Key: delivery.id`. Keep an idempotency ledger across relay restarts.
3. Return `{v:1, id, channelId, fingerprint, state:'delivered', externalMessageId}` only after provider acceptance. Expose the same receipt through `GET /deliveries/:id`; use 404 only when no receipt exists.
4. Sign requests and authenticate the user before forwarding a reply to NesterAI. A signed relay message that merely copies an unverified Teams display name or email From address is insufficient.

Requests use `Authorization: Bearer <token>`, `X-Nester-Timestamp` as epoch seconds and `X-Nester-Signature: v1=<hex HMAC-SHA256>`. The signed bytes are `v1:<timestamp>:<METHOD>:<path>:` followed by the exact body. `signRelayRequest` and `verifyRelaySignature` implement this convention; signatures expire after five minutes.

`parseReply` requires an already-known expected `CommunicationMessage`. Reply JSON contains `v`, `provider`, `organizationId`, `eventId`, `actor:{id, authenticated:true, tenantId? ,email?}`, `deliveryId`, `projectId`, `channelId`, `featureId`, `scopeHash`, `interactionId`, `action` and optional `answer`. Teams replies must match the route tenant. Email replies require an authenticated mailbox identity among the configured recipients. The coordinator still checks current membership and action authority. Persist `eventId` in the workflow inbox so a valid signed reply cannot be applied twice.

Both relay adapters journal delivery attempts and reconcile uncertain writes through receipt lookup. No live Teams tenant, mail-provider delivery or reply acceptance has been established by the included local HTTP tests.

`TelegramCommunicationAdapter` and `WhatsAppCommunicationAdapter` implement native project destinations with explicit member bindings and a required current-access callback. Telegram supports private chats and completely mapped project groups; WhatsApp uses approved one-parameter body templates for opted-in individual recipients (phone number or business-scoped ID). Both preserve delivery correlation across restart and refuse blind retries after unknown outcomes. Webhooks return bounded decisions on issued requests for the coordinator to authorize and persist, never self-approved work. See [self-hosting](../../docs/SELF-HOSTING.md) for setup and live acceptance.
