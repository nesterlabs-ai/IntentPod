import {
  FileRecordingRetentionStore,
  RecordingRetentionService,
  type RecordingRetentionNoticePublisher
} from '@nester/attendee'

export class HttpRecordingRetentionNoticePublisher implements RecordingRetentionNoticePublisher {
  constructor(
    private readonly slackConnectorUrl: string,
    private readonly internalToken: string,
    private readonly fetchClient: typeof globalThis.fetch = globalThis.fetch
  ) {}

  async publish(message: { channel: string; noticeId: string; text: string }): Promise<string> {
    const response = await this.fetchClient(
      `${this.slackConnectorUrl.replace(/\/+$/, '')}/internal/retention-notice`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-token': this.internalToken },
        body: JSON.stringify(message)
      }
    )
    if (!response.ok) throw new Error('retention_notice_unavailable')
    const body: unknown = await response.json()
    if (!isRecord(body) || typeof body.messageId !== 'string' || !body.messageId) {
      throw new Error('invalid_retention_notice_response')
    }
    return body.messageId
  }
}

export function createRecordingRetentionRuntime(
  env: NodeJS.ProcessEnv,
  fetchClient: typeof globalThis.fetch = globalThis.fetch,
  now: () => Date = () => new Date()
): RecordingRetentionService {
  const required = [
    'RECORDING_RETENTION_FILE',
    'SLACK_CONNECTOR_INTERNAL_URL',
    'INTERNAL_API_TOKEN',
    'PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS'
  ] as const
  if (required.some((name) => !env[name]?.trim())) {
    throw new Error(`${required.slice(0, -1).join(', ')} and ${required.at(-1)} are required`)
  }
  const authorizedConfirmerIds = (env.PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS as string)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  return new RecordingRetentionService({
    store: new FileRecordingRetentionStore(env.RECORDING_RETENTION_FILE as string),
    noticePublisher: new HttpRecordingRetentionNoticePublisher(
      env.SLACK_CONNECTOR_INTERNAL_URL as string,
      env.INTERNAL_API_TOKEN as string,
      fetchClient
    ),
    policy: { authorizedConfirmerIds, authorizedOperatorIds: [] },
    now
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
