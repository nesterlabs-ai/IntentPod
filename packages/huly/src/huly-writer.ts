import { createHash } from 'node:crypto'

import { connectHuly, type HulyClientFactory } from './huly-client.js'
import { isGroundedMeetingActionItem } from '@nester/core'
import type { KeyDiscussion, MeetingActionItem, MeetingAnalysis, MeetingClaim, MeetingTranscript } from '@nester/core'

const DOCUMENT_CLASS = 'document:class:Document'
const TEAMSPACE_CLASS = 'document:class:Teamspace'
const NO_PARENT = 'document:ids:NoParent'
const ISSUE_CLASS = 'tracker:class:Issue'
const PROJECT_CLASS = 'tracker:class:Project'
const NO_ISSUE_PARENT = 'tracker:ids:NoParent'
const TAG_ELEMENT_CLASS = 'tags:class:TagElement'
const TAG_REFERENCE_CLASS = 'tags:class:TagReference'
const SPACE_CLASS = 'core:space:Space'
const WORKSPACE_SPACE = 'core:space:Workspace'
const DEFAULT_ISSUE_TYPE = 'tracker:taskTypes:Issue'
const DEFAULT_TAG_CATEGORY = 'tracker:category:Other'
const DEFAULT_PROJECT_TYPE = 'tracker:ids:ClassingProjectType'
const DEFAULT_ISSUE_STATUS = 'tracker:status:Todo'

export interface HulyWriterConfig {
  url: string
  workspace: string
  email: string
  password: string
  actionProject?: string
}

export interface HulyWriteRouting {
  project?: { projectId: string; identifier: string; teamspaceId: string; parentDocumentId: string }
  confidence: 'confirmed' | 'high' | 'medium' | 'unlinked'
  evidence: Array<{ evidenceId: string; occurredAt: string; quote: string }>
}

export interface HulyMeetingKnowledgeReference {
  eventId: string
  workspaceId: string
  documentId: string
  revision: string
  operation?: 'update' | 'archive' | 'delete'
  teamspaceId: string
  projectId: string
  occurrenceId: string
  seriesId?: string
  observedAt: string
  meetingStart: string
  meetingEnd: string
  claims?: MeetingClaim[]
  canonicalUrl: string
}

export interface HulyMeetingWriteReceipt {
  documentId: string
  knowledgeReference?: HulyMeetingKnowledgeReference
}

export class HulyWriter {
  constructor(
    private readonly config: HulyWriterConfig,
    private readonly connect: HulyClientFactory = connectHuly
  ) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): HulyWriter {
    if (!env.HULY_EMAIL || !env.HULY_PASSWORD) {
      throw new Error('HULY_EMAIL and HULY_PASSWORD are required')
    }
    if (!env.HULY_URL || !env.HULY_WORKSPACE) throw new Error('HULY_URL and HULY_WORKSPACE are required')

    return new HulyWriter({
      url: env.HULY_URL,
      workspace: env.HULY_WORKSPACE,
      email: env.HULY_EMAIL,
      password: env.HULY_PASSWORD,
      actionProject: env.HULY_ACTION_PROJECT ?? 'MEET'
    })
  }

  async refileMeeting(
    meetingId: string,
    actionItemCount: number,
    project: { projectId: string; identifier: string; teamspaceId: string; parentDocumentId: string },
    identity?: Pick<MeetingTranscript, 'id' | 'topic' | 'start' | 'end' | 'projectLink'>
  ): Promise<HulyMeetingKnowledgeReference | undefined> {
    const client = await this.connect(this.config.url, {
      email: this.config.email,
      password: this.config.password,
      workspace: this.config.workspace
    })
    try {
      const teamspace = await client.findOne(TEAMSPACE_CLASS, { _id: project.teamspaceId })
      const parent = project.parentDocumentId === NO_PARENT
        ? { _id: NO_PARENT, space: teamspace?._id }
        : await client.findOne(DOCUMENT_CLASS, { _id: project.parentDocumentId })
      if (!teamspace || !parent || parent.space !== teamspace._id) throw new Error('invalid_project_document_target')
      const document = await this.resolveMeetingDocument(client, meetingId)
      if (!document) {
        if (identity) throw new Error('meeting_document_not_found_for_knowledge_handoff')
        return undefined
      }
      const documentId = document._id
      if (document.space !== teamspace._id || document.parent !== project.parentDocumentId) {
        if (typeof document.space !== 'string') throw new Error('invalid_existing_meeting_document')
        await client.updateDoc(DOCUMENT_CLASS, document.space, documentId, {
          space: teamspace._id,
          parent: project.parentDocumentId
        })
      }
      const issueIds = Array.from({ length: actionItemCount }, (_, index) => actionIssueId(meetingId, index))
      const targetProject = actionItemCount > 0
        ? await client.findOne(PROJECT_CLASS, { _id: project.projectId })
        : undefined
      if (actionItemCount > 0 && !targetProject) throw new Error('invalid_project_issue_target')
      const targetStatus = targetProject ? stringField(targetProject, 'defaultIssueStatus') : undefined
      if (targetProject && !targetStatus) throw new Error(`Huly action project ${project.identifier} has no default issue status`)
      for (const issueId of issueIds) {
        const issue = await client.findOne(ISSUE_CLASS, { _id: issueId })
        if (!issue || issue.space === project.projectId) continue
        if (typeof issue.space !== 'string') throw new Error('invalid_existing_action_item')
        const sequence = await incrementProjectSequence(client, project.projectId, project.identifier)
        await client.updateDoc(ISSUE_CLASS, issue.space, issueId, {
          space: project.projectId,
          status: targetStatus,
          number: sequence,
          identifier: `${project.identifier}-${sequence}`
        })
      }
      const references = await client.findAll(TAG_REFERENCE_CLASS, { attachedTo: { $in: [documentId, ...issueIds] } })
      for (const reference of references) {
        if (typeof reference.space !== 'string' || typeof reference.attachedTo !== 'string') throw new Error('invalid_label_reference')
        if (reference.title === 'needs-link') {
          if (!client.removeDoc) throw new Error('huly_remove_doc_unavailable')
          await client.removeDoc(TAG_REFERENCE_CLASS, reference.space, reference._id)
        } else {
          const targetSpace = reference.attachedTo === documentId ? teamspace._id : project.projectId
          if (reference.space !== targetSpace) {
            await client.updateDoc(TAG_REFERENCE_CLASS, reference.space, reference._id, { space: targetSpace })
          }
        }
      }
      if (identity) {
        const settledDocument = await client.findOne(DOCUMENT_CLASS, { _id: documentId })
        return buildKnowledgeReference(
          this.config,
          { ...identity, source: 'zoom', participants: [], utterances: [] },
          { confidence: 'confirmed', project, evidence: [] },
          documentId,
          teamspace._id,
          settledDocument,
          undefined
        )
      }
      return undefined
    } finally {
      await client.close()
    }
  }

  async write(meeting: MeetingTranscript, analysis?: MeetingAnalysis | string, routing?: HulyWriteRouting): Promise<string> {
    return (await this.writeMeeting(meeting, analysis, routing, false)).documentId
  }

  async writeWithKnowledgeReceipt(
    meeting: MeetingTranscript,
    analysis?: MeetingAnalysis | string,
    routing?: HulyWriteRouting
  ): Promise<HulyMeetingWriteReceipt> {
    return this.writeMeeting(meeting, analysis, routing, true)
  }

  private async writeMeeting(
    meeting: MeetingTranscript,
    analysis?: MeetingAnalysis | string,
    routing?: HulyWriteRouting,
    includeKnowledgeReference = false
  ): Promise<HulyMeetingWriteReceipt> {
    const client = await this.connect(this.config.url, {
      email: this.config.email,
      password: this.config.password,
      workspace: this.config.workspace
    })

    try {
      let effectiveRouting = routing
      let teamspace = routing?.project
        ? await client.findOne(TEAMSPACE_CLASS, { _id: routing.project.teamspaceId })
        : await client.findOne(TEAMSPACE_CLASS, { name: 'Meetings' })
      let parentDocument: Record<string, unknown> | undefined
      if (routing?.project && teamspace !== undefined && routing.project.parentDocumentId !== NO_PARENT) {
        parentDocument = await client.findOne(DOCUMENT_CLASS, { _id: routing.project.parentDocumentId })
      }
      // Fall back whenever no teamspace resolved, not only when a project was
      // found and mismatched. A meeting with no project link at all — an ad-hoc
      // recording carrying no calendar metadata — reached here with routing
      // undefined, skipped this branch entirely and was lost. Notes nobody can
      // find are the same as notes nobody took.
      if (teamspace === undefined
        || (routing?.project && routing.project.parentDocumentId !== NO_PARENT && parentDocument?.space !== teamspace._id)) {
        teamspace = await client.findOne(TEAMSPACE_CLASS, { name: 'Meetings' })
        effectiveRouting = { confidence: 'unlinked', evidence: routing?.evidence ?? [] }
      }
      if (teamspace === undefined) {
        throw new Error("Meetings teamspace was not found; create it in Space before ingesting meetings")
      }

      // Tracker issues need complete provenance and a stable id. Without them the
      // issues are skipped, not the meeting: the document still carries the
      // action items as text, and an unroutable recording has no project to file
      // issues against anyway. Refusing the whole write here discarded a
      // 310-utterance transcript over issues that could never have been created.
      const issuesAreSafe = meeting.id !== undefined
        && (routing?.evidence.length ?? 0) > 0
        && routing!.evidence.every(({ evidenceId, occurredAt, quote }) => Boolean(evidenceId && occurredAt && quote))

      const title = `${meeting.topic} — ${meeting.start.slice(0, 10)}`
      const deterministicDocumentId = meeting.id
        ? stableId(`huly-meeting-document:${meeting.id}`)
        : undefined
      const deterministicDocument = deterministicDocumentId
        ? await client.findOne(DOCUMENT_CLASS, { _id: deterministicDocumentId })
        : undefined
      const adoptedDocument = meeting.id
        ? await this.resolveAdoptedMeetingDocument(client, meeting.id)
        : undefined
      if (deterministicDocument && adoptedDocument && deterministicDocument._id !== adoptedDocument._id) {
        throw new Error('ambiguous_existing_meeting_document')
      }
      const knownDocument = deterministicDocument ?? adoptedDocument
      const legacyBotTitle = meeting.id
        ? `Zoom meeting ${meeting.id} — ${meeting.start.slice(0, 10)}`
        : undefined
      const legacyTitles = legacyBotTitle ? [...new Set([title, legacyBotTitle])] : []
      const legacyCandidates = knownDocument === undefined && legacyTitles.length > 0
        ? await client.findAll(DOCUMENT_CLASS, { title: { $in: legacyTitles }, space: teamspace._id })
        : []
      const legacyDocuments = []
      for (const candidate of legacyCandidates) {
        const candidateTitle = stringField(candidate, 'title')
        if (candidateTitle === legacyBotTitle) {
          legacyDocuments.push(candidate)
          continue
        }
        if (candidateTitle !== title) continue
        const contentReference = stringField(candidate, 'content')
        if (!contentReference || !client.fetchMarkup) throw new Error('unverifiable_existing_meeting_document')
        const existingMarkup = await client.fetchMarkup(
          DOCUMENT_CLASS, candidate._id, 'content', contentReference, 'markdown'
        )
        if (sameTranscript(existingMarkup, meeting)) legacyDocuments.push(candidate)
      }
      if (legacyDocuments.length > 1) throw new Error('ambiguous_existing_meeting_document')
      const existingDocument = knownDocument ?? legacyDocuments[0]
      const documentAttributes = {
        title,
        content: '',
        parent: effectiveRouting?.project?.parentDocumentId ?? NO_PARENT,
        // Huly ranks are lexicographically sortable. A timestamp keeps new
        // meetings ordered without requiring a separate read for neighboring ranks.
        rank: meeting.start
      }
      const documentId = existingDocument?._id ?? (
        deterministicDocumentId
          ? await client.createDoc(DOCUMENT_CLASS, teamspace._id, documentAttributes, deterministicDocumentId)
          : await client.createDoc(DOCUMENT_CLASS, teamspace._id, documentAttributes)
      )
      let documentSpace = teamspace._id
      if (existingDocument) {
        const existingSpace = stringField(existingDocument, 'space')
        if (!existingSpace) throw new Error('invalid_existing_meeting_document')
        if (effectiveRouting?.project) {
          await this.moveMeetingDocument(client, existingDocument, teamspace._id, documentAttributes.parent)
        } else {
          documentSpace = existingSpace
        }
      }

      if (legacyDocuments[0] && stringField(legacyDocuments[0], 'title') !== title) {
        const sourceSpace = stringField(legacyDocuments[0], 'space')
        if (!sourceSpace) throw new Error('invalid_existing_meeting_document')
        await client.updateDoc(DOCUMENT_CLASS, sourceSpace, documentId, { title })
      }

      const documentLabels = ['auto']
      if (effectiveRouting?.confidence === 'medium') documentLabels.push('needs-review')
      if (effectiveRouting?.confidence === 'unlinked') documentLabels.push('needs-link')
      for (const label of documentLabels) {
        await this.addLabel(
          client,
          DOCUMENT_CLASS,
          documentSpace,
          documentId,
          label,
          label === 'auto' && meeting.id && documentId !== deterministicDocumentId
            ? meetingIdentityReferenceId(meeting.id)
            : undefined
        )
      }

      // Upload separately rather than passing markup to createDoc: api-client
      // assigns the un-awaited uploadMarkup promise, which persists as {} and
      // leaves the document blank in the UI.
      await this.attachMarkup(
        client,
        DOCUMENT_CLASS,
        documentSpace,
        documentId,
        'content',
        renderMeetingDocument(meeting, analysis),
        existingDocument === undefined ? undefined : stringField(existingDocument, 'content')
      )

      const groundedActionItems = typeof analysis === 'object'
        ? analysis.actionItems.filter((item) => isGroundedMeetingActionItem(item, meeting)) : []
      if (groundedActionItems.length > 0 && issuesAreSafe) {
        await this.writeActionItems(client, meeting, groundedActionItems, documentId, title, effectiveRouting)
      }

      const knowledgeReference = includeKnowledgeReference && effectiveRouting?.confidence === 'confirmed' && effectiveRouting.project
        ? buildKnowledgeReference(
            this.config, meeting, { ...effectiveRouting, project: effectiveRouting.project }, documentId, documentSpace,
            await client.findOne(DOCUMENT_CLASS, { _id: documentId }), analysis
          )
        : undefined
      return { documentId, ...(knowledgeReference ? { knowledgeReference } : {}) }
    } finally {
      await client.close()
    }
  }

  /**
   * Uploads markdown into a Huly collaborative field and points the field at the
   * resulting blob. Done as an explicit upload-then-update because api-client's
   * processMarkup assigns the un-awaited upload promise, which the server stores
   * as an empty object — the field then renders blank.
   */
  private async attachMarkup(
    client: Awaited<ReturnType<HulyClientFactory>>,
    objectClass: string,
    space: string,
    objectId: string,
    attribute: string,
    markdownBody: string,
    existingReference?: string
  ): Promise<void> {
    // A field that already holds collaborative content cannot be uploaded again —
    // the collaborator answers "content already exists" and the whole re-ingest
    // fails before the refreshed transcript lands. Updating keeps the existing
    // blob reference, so the document does not need re-pointing.
    if (existingReference !== undefined && existingReference !== '' && client.updateMarkup !== undefined) {
      await client.updateMarkup(objectClass, objectId, attribute, markdownBody, 'markdown')
      return
    }
    const reference = await client.uploadMarkup(objectClass, objectId, attribute, markdownBody, 'markdown')
    await client.updateDoc(objectClass, space, objectId, { [attribute]: reference })
  }

  private async resolveMeetingDocument(
    client: Awaited<ReturnType<HulyClientFactory>>,
    meetingId: string
  ): Promise<(Record<string, unknown> & { _id: string }) | undefined> {
    const deterministicDocument = await client.findOne(
      DOCUMENT_CLASS, { _id: stableId(`huly-meeting-document:${meetingId}`) }
    )
    const adoptedDocument = await this.resolveAdoptedMeetingDocument(client, meetingId)
    if (deterministicDocument && adoptedDocument && deterministicDocument._id !== adoptedDocument._id) {
      throw new Error('ambiguous_existing_meeting_document')
    }
    return deterministicDocument ?? adoptedDocument
  }

  private async resolveAdoptedMeetingDocument(
    client: Awaited<ReturnType<HulyClientFactory>>,
    meetingId: string
  ): Promise<(Record<string, unknown> & { _id: string }) | undefined> {
    const reference = await client.findOne(
      TAG_REFERENCE_CLASS, { _id: meetingIdentityReferenceId(meetingId) }
    )
    if (!reference) return undefined
    const documentId = stringField(reference, 'attachedTo')
    const tagId = stringField(reference, 'tag')
    const referenceSpace = stringField(reference, 'space')
    const referenceColor = numberField(reference, 'color')
    if (!documentId
      || !tagId
      || !referenceSpace
      || referenceColor === undefined
      || reference.attachedToClass !== DOCUMENT_CLASS
      || reference.collection !== 'labels'
      || reference.title !== 'auto') {
      throw new Error('invalid_existing_meeting_identity')
    }
    const tag = await client.findOne(TAG_ELEMENT_CLASS, { _id: tagId })
    if (!tag
      || tag.title !== 'auto'
      || tag.targetClass !== DOCUMENT_CLASS
      || numberField(tag, 'color') !== referenceColor) {
      throw new Error('invalid_existing_meeting_identity')
    }
    const document = await client.findOne(DOCUMENT_CLASS, { _id: documentId })
    if (!document) throw new Error('invalid_existing_meeting_identity')
    return document
  }

  private async moveMeetingDocument(
    client: Awaited<ReturnType<HulyClientFactory>>,
    document: Record<string, unknown> & { _id: string },
    targetSpace: string,
    targetParent: string
  ): Promise<void> {
    const sourceSpace = stringField(document, 'space')
    if (!sourceSpace) throw new Error('invalid_existing_meeting_document')
    if (sourceSpace !== targetSpace || document.parent !== targetParent) {
      await client.updateDoc(DOCUMENT_CLASS, sourceSpace, document._id, {
        space: targetSpace,
        parent: targetParent
      })
    }
    const references = await client.findAll(TAG_REFERENCE_CLASS, { attachedTo: document._id })
    for (const reference of references) {
      const referenceSpace = stringField(reference, 'space')
      if (!referenceSpace) throw new Error('invalid_label_reference')
      if (referenceSpace !== targetSpace) {
        await client.updateDoc(TAG_REFERENCE_CLASS, referenceSpace, reference._id, { space: targetSpace })
      }
    }
  }

  private async writeActionItems(
    client: Awaited<ReturnType<HulyClientFactory>>,
    meeting: MeetingTranscript,
    actionItems: MeetingActionItem[],
    documentId: string,
    documentTitle: string,
    routing?: HulyWriteRouting
  ): Promise<void> {
    const routedProject = routing?.confidence === 'confirmed' || routing?.confidence === 'high' ? routing.project : undefined
    const projectIdentifier = routedProject?.identifier ?? (this.config.actionProject ?? 'MEET')
    const project = await this.ensureActionProject(client, projectIdentifier)
    const status = stringField(project, 'defaultIssueStatus')
    if (!status) {
      throw new Error(`Huly action project ${projectIdentifier} has no default issue status`)
    }
    const labels = ['auto']
    if (routing?.confidence === 'high' || routing?.confidence === 'medium') labels.push('needs-review')
    if (routing?.confidence === 'unlinked') labels.push('needs-link')
    const documentUrl = buildDocumentUrl(this.config.url, this.config.workspace, documentTitle, documentId)

    for (const [index, item] of actionItems.entries()) {
      const issueId = actionIssueId(meeting.id as string, index)
      if (await client.findOne(ISSUE_CLASS, { _id: issueId }) !== undefined) continue

      const sequence = await incrementProjectSequence(client, project._id, projectIdentifier)
      await client.addCollection(
        ISSUE_CLASS,
        project._id,
        NO_ISSUE_PARENT,
        ISSUE_CLASS,
        'subIssues',
        {
          title: item.owner ? `${item.owner}: ${item.description}` : item.description,
          description: '',
          status,
          number: sequence,
          kind: DEFAULT_ISSUE_TYPE,
          identifier: `${projectIdentifier}-${sequence}`,
          priority: 0,
          assignee: null,
          component: null,
          estimation: 0,
          remainingTime: 0,
          reportedTime: 0,
          reports: 0,
          subIssues: 0,
          parents: [],
          childInfo: [],
          dueDate: null,
          rank: `${meeting.start}:${index.toString().padStart(6, '0')}`
        },
        issueId
      )
      await this.attachMarkup(
        client,
        ISSUE_CLASS,
        project._id,
        issueId,
        'description',
        renderIssueEvidence(documentTitle, documentUrl, routing?.evidence ?? [])
      )
      for (const label of labels) {
        await this.addLabel(client, ISSUE_CLASS, project._id, issueId, label)
      }
    }
  }

  private async ensureActionProject(
    client: Awaited<ReturnType<HulyClientFactory>>,
    identifier: string
  ): Promise<Record<string, unknown> & { _id: string }> {
    const existing = await client.findOne(PROJECT_CLASS, { identifier })
    if (existing !== undefined) return existing

    const id = stableId(`huly-action-project:${identifier}`)
    const account = await client.getAccount()
    const project = {
      _id: id,
      name: 'Meeting action items',
      description: 'Inbox for action items extracted from meetings',
      private: false,
      members: [account.uuid],
      owners: [account.uuid],
      archived: false,
      identifier,
      sequence: 0,
      defaultIssueStatus: DEFAULT_ISSUE_STATUS,
      defaultTimeReportDay: 'CurrentWorkDay',
      type: DEFAULT_PROJECT_TYPE
    }
    const { _id, ...attributes } = project
    await client.createDoc(PROJECT_CLASS, id, attributes, id)
    return project
  }

  private async addLabel(
    client: Awaited<ReturnType<HulyClientFactory>>,
    targetClass: string,
    space: string,
    objectId: string,
    title: string,
    referenceId?: string
  ): Promise<void> {
    const tag = await this.ensureTag(client, targetClass, title)
    const attributes = { tag: tag._id, title, color: numberField(tag, 'color') ?? 0 }
    if (targetClass === DOCUMENT_CLASS) {
      // Re-ingesting a meeting re-applies its labels. The document reference id is
      // deterministic, so inserting it a second time violates the tag primary key
      // and fails the whole write before the refreshed transcript is attached.
      const id = referenceId ?? stableId(`huly-label-reference:${targetClass}:${objectId}:${title}`)
      if (await client.findOne(TAG_REFERENCE_CLASS, { _id: id }) !== undefined) return
      await client.addCollection(TAG_REFERENCE_CLASS, space, objectId, targetClass, 'labels', attributes, id)
      return
    }
    const existing = await client.findOne(TAG_REFERENCE_CLASS, {
      attachedTo: objectId, attachedToClass: targetClass, title
    })
    if (existing !== undefined) return
    await client.addCollection(TAG_REFERENCE_CLASS, space, objectId, targetClass, 'labels', attributes)
  }

  private async ensureTag(
    client: Awaited<ReturnType<HulyClientFactory>>,
    targetClass: string,
    title: string
  ): Promise<Record<string, unknown> & { _id: string }> {
    const existing = await client.findOne(TAG_ELEMENT_CLASS, { targetClass, title })
    if (existing !== undefined) return existing

    const id = stableId(`huly-label:${targetClass}:${title}`)
    await client.createDoc(TAG_ELEMENT_CLASS, WORKSPACE_SPACE, {
      title,
      description: 'Automatically generated',
      targetClass,
      color: 0,
      category: DEFAULT_TAG_CATEGORY
    }, id)
    return { _id: id, color: 0 }
  }
}

function actionIssueId(meetingId: string, index: number): string {
  return stableId(`${meetingId}:${index}`)
}

function meetingIdentityReferenceId(meetingId: string): string {
  return stableId(`huly-meeting-identity:${meetingId}`)
}

function renderIssueEvidence(
  documentTitle: string,
  documentUrl: string,
  evidence: HulyWriteRouting['evidence']
): string {
  const citations = evidence.map(({ evidenceId, occurredAt, quote }) => (
    `- ${evidenceId} · ${occurredAt} · “${quote}”`
  ))
  return [`From meeting [${documentTitle}](${documentUrl}).`, ...citations].join('\n')
}

function stableId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

function buildKnowledgeReference(
  config: HulyWriterConfig,
  meeting: MeetingTranscript,
  routing: HulyWriteRouting & { project: NonNullable<HulyWriteRouting['project']> },
  documentId: string,
  documentSpace: string,
  settledDocument: (Record<string, unknown> & { _id: string }) | undefined,
  analysis: MeetingAnalysis | string | undefined
): HulyMeetingKnowledgeReference {
  if (!meeting.id || !settledDocument || documentSpace !== routing.project.teamspaceId) {
    throw new Error('unsettled_meeting_knowledge_reference')
  }
  const revision = hulyDocumentRevision(settledDocument)
  const observedAt = hulyObservedAt(settledDocument, meeting.end)
  const seriesKey = meeting.projectLink?.recurringEventId ?? meeting.projectLink?.icalUid ?? meeting.projectLink?.eventId
  const seriesId = seriesKey ? `ms:${base64url(config.workspace)}:${base64url(seriesKey)}` : undefined
  const anchor = meeting.projectLink?.recurrenceAnchorStart ?? meeting.start
  const occurrenceHash = createHash('sha256').update(JSON.stringify([seriesKey ?? meeting.id, anchor])).digest('hex')
  const occurrenceId = `mo:${base64url(config.workspace)}:${occurrenceHash}`
  const title = `${meeting.topic} — ${meeting.start.slice(0, 10)}`
  const canonicalUrl = buildDocumentUrl(config.url, config.workspace, title, documentId)
  if (new URL(canonicalUrl).protocol !== 'https:') throw new Error('invalid_meeting_knowledge_url')
  const eventHash = createHash('sha256').update(JSON.stringify([documentId, revision, 'update'])).digest('hex')
  return {
    eventId: `ce:document:${eventHash}`,
    workspaceId: config.workspace,
    documentId,
    revision,
    operation: 'update',
    teamspaceId: documentSpace,
    projectId: routing.project.projectId,
    occurrenceId,
    ...(seriesId ? { seriesId } : {}),
    observedAt,
    meetingStart: meeting.start,
    meetingEnd: meeting.end,
    ...(typeof analysis === 'object' && analysis.claims?.length ? { claims: structuredClone(analysis.claims) } : {}),
    canonicalUrl
  }
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

export function hulyDocumentRevision(document: Record<string, unknown> & { _id: string }): string {
  const nativeRevision = typeof document._rev === 'string' || typeof document._rev === 'number'
    ? String(document._rev) : undefined
  if (nativeRevision) return `rv:document:${base64url(nativeRevision)}`
  const revisionHash = createHash('sha256').update(JSON.stringify([
    document._id, null, document.modifiedOn ?? null, document.content ?? null
  ])).digest('hex')
  return `rv:document:${revisionHash}`
}

function hulyObservedAt(document: Record<string, unknown>, fallback: string): string {
  const modified = document.modifiedOn
  if (typeof modified === 'number' && Number.isFinite(modified)) return new Date(modified).toISOString()
  if (typeof modified === 'string' && !Number.isNaN(Date.parse(modified))) return new Date(modified).toISOString()
  return fallback
}

async function incrementProjectSequence(
  client: Awaited<ReturnType<HulyClientFactory>>,
  projectId: string,
  projectIdentifier: string
): Promise<number> {
  const result = await client.updateDoc(
    PROJECT_CLASS,
    SPACE_CLASS,
    projectId,
    { $inc: { sequence: 1 } },
    true
  )
  if (!isRecord(result) || !isRecord(result.object) || typeof result.object.sequence !== 'number') {
    throw new Error(`Huly action project ${projectIdentifier} did not return its updated issue sequence`)
  }
  return result.object.sequence
}

function buildDocumentUrl(baseUrl: string, workspace: string, title: string, id: string): string {
  const slug = title.toLowerCase()
    .replace(/[^a-z0-9.\-\s]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${baseUrl.replace(/\/+$/, '')}/workbench/${workspace}/document/${slug ? `${slug}-` : ''}${id}`
}

function stringField(value: Record<string, unknown>, field: string): string | undefined {
  return typeof value[field] === 'string' ? value[field] : undefined
}

function numberField(value: Record<string, unknown>, field: string): number | undefined {
  return typeof value[field] === 'number' ? value[field] : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function renderMeetingDocument(
  meeting: MeetingTranscript,
  analysis?: MeetingAnalysis | string
): string {
  const summarySection = renderSummary(analysis)
  const actionItemsSection = typeof analysis === 'object'
    ? renderActionItems(analysis.actionItems.filter((item) => isGroundedMeetingActionItem(item, meeting)))
    : '_No action items were extracted._'
  const transcriptSection = 'notes' in meeting
    ? meeting.notes
    : meeting.utterances.map(renderUtterance).join('\n\n')

  const keyDiscussionsSection = typeof analysis === 'object' && analysis.keyDiscussions.length > 0
    ? renderKeyDiscussions(analysis.keyDiscussions)
    : '_No key discussions were extracted._'
  const insightsSection = typeof analysis === 'object' && analysis.insights.length > 0
    ? analysis.insights.map((insight) => `- ${insight}`).join('\n')
    : '_No insights were extracted._'
  const sections = [
    // Provenance leads, because it changes how everything below should be read.
    ...(meeting.provenance ? [`> ${meeting.provenance}`] : []),
    `## Summary\n\n${summarySection}`,
    `## Key discussions\n\n${keyDiscussionsSection}`,
    `## Insights\n\n${insightsSection}`
  ]
  // Claims only ever populate from authority-supplied source claims, so a transcript
  // meeting has none by construction. An empty heading reads as a broken document to
  // whoever the notes get shared with, so the section appears only when it has content.
  if (typeof analysis === 'object' && analysis.claims?.length) {
    sections.push(`## Trusted claims\n\n${analysis.claims.map((claim) => `- ${JSON.stringify(claim)}`).join('\n')}`)
  }
  sections.push(`## Action items\n\n${actionItemsSection}`)
  sections.push(`## Transcript\n\n${transcriptSection}`)
  return sections.join('\n\n')
}

function renderSummary(analysis?: MeetingAnalysis | string): string {
  if (typeof analysis === 'string') {
    return analysis.trim() || '_No summary was generated._'
  }
  if (analysis === undefined) {
    return '_No summary was generated._'
  }

  const highlights = analysis.participantHighlights
    .map(({ participant, bullets }) => `### ${participant}\n\n${bullets.map((bullet) => `- ${bullet}`).join('\n')}`)
    .join('\n\n')
  return highlights ? `${analysis.summary}\n\n${highlights}` : analysis.summary
}

function renderKeyDiscussions(discussions: KeyDiscussion[]): string {
  return discussions
    .map(({ topic, points }) => `### ${topic}\n\n${points.map((point) => `- ${point}`).join('\n')}`)
    .join('\n\n')
}

function renderActionItems(actionItems: MeetingActionItem[]): string {
  if (actionItems.length === 0) {
    return '_No action items were extracted._'
  }

  return actionItems.map(({ owner, description }) => (
    owner ? `- [ ] **${owner}:** ${description}` : `- [ ] ${description}`
  )).join('\n')
}

function renderUtterance(utterance: { speaker: string; ts: string; text: string }): string {
  const time = new Date(utterance.ts).toISOString().slice(11, 19)
  return `**${utterance.speaker}** [${time}]: ${utterance.text}`
}

function sameTranscript(existingMarkup: string, meeting: MeetingTranscript): boolean {
  const transcript = 'notes' in meeting
    ? meeting.notes ?? ''
    : meeting.utterances.map(renderUtterance).join('\n\n')
  if (!transcript.trim()) return false
  return normalizeMarkup(existingMarkup).includes(normalizeMarkup(transcript))
}

function normalizeMarkup(value: string): string {
  return value.replace(/\r\n/g, '\n').trim()
}
