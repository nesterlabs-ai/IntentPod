import type { KnowledgeRecord } from '@nester/knowledge'

import { DEFAULT_SPACE, EntityRegistry, personEntity, type Entity } from './entities.js'
import { RelationGraph } from './relations.js'

/** Runtime projection rebuilt only from authority-supplied typed Tracker facts. */
export interface OperationalKnowledgeGraph {
  entities: EntityRegistry
  relations: RelationGraph
  recordIdsByEntity: Map<string, string[]>
}

export function buildOperationalKnowledgeGraph(records: readonly KnowledgeRecord[]): OperationalKnowledgeGraph {
  const entities = new EntityRegistry()
  const relations = new RelationGraph()
  const recordIdsByEntity = new Map<string, string[]>()

  for (const record of records) {
    for (const evidence of record.evidence) {
      const projectName = evidence.trackerFacts?.projectName ?? evidence.trackerIssueFacts?.projectName
      if (!projectName) continue
      const projectId = `project:${slug(record.projectId)}`
      register(entities, recordIdsByEntity, {
        id: projectId, kind: 'project', name: projectName, space: DEFAULT_SPACE.project,
        aliases: [record.projectId, record.title], projectIds: [record.projectId]
      }, record.id)

      const issues = evidence.trackerIssueFacts ? [evidence.trackerIssueFacts] : (evidence.trackerFacts?.pendingItems ?? [])
      for (const issue of issues) {
        if (!issue.identifier) continue
        const issueId = `issue:${slug(issue.identifier)}`
        register(entities, recordIdsByEntity, {
          id: issueId, kind: 'issue', name: issue.title, space: DEFAULT_SPACE.issue,
          aliases: [issue.identifier], projectIds: [record.projectId]
        }, record.id)
        if (issue.assignee?.state !== 'assigned') continue
        const owner = personEntity(issue.assignee.displayName, [record.projectId])
        register(entities, recordIdsByEntity, owner, record.id)
        relations.add({
          from: owner.id, to: issueId, kind: 'owns', observedAt: evidence.occurredAt,
          evidenceId: evidence.evidenceId
        })
      }
    }
  }
  return { entities, relations, recordIdsByEntity }
}

function register(
  registry: EntityRegistry,
  recordIdsByEntity: Map<string, string[]>,
  entity: Entity,
  recordId: string
): void {
  registry.register(entity)
  recordIdsByEntity.set(entity.id, [...new Set([...(recordIdsByEntity.get(entity.id) ?? []), recordId])])
}

function slug(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')
}
