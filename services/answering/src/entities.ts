/**
 * Entities that outlive the projects referencing them.
 *
 * A project is an overlay: RETL links a client, some people and a few
 * deliverables, and it ends in January. Those things do not end with it. Holding
 * them in a domain space rather than inside the project is what lets the next
 * engagement start with context instead of an empty index.
 *
 * Storage is separated from visibility here, and only storage changes. Which
 * records a principal may see is still decided by project membership through
 * allowedPrincipals; nothing in this module widens what anyone can read.
 */

/** Stable domains, in the sense the Second Brain design uses the term. */
export type KnowledgeSpace = 'clients' | 'delivery' | 'people' | 'internal'

export type EntityKind = 'person' | 'client' | 'project' | 'issue' | 'deliverable' | 'decision' | 'milestone'

export interface Entity {
  /** Stable key, e.g. "person:jordan-rivera". Never reused for another subject. */
  id: string
  kind: EntityKind
  name: string
  space: KnowledgeSpace
  /** Other forms the same subject is referred to by, including identifiers. */
  aliases: string[]
  /** Projects that reference this entity. An entity is never copied per project. */
  projectIds: string[]
}

/** Where each kind of entity lives when nothing more specific is configured. */
export const DEFAULT_SPACE: Readonly<Record<EntityKind, KnowledgeSpace>> = {
  person: 'people',
  client: 'clients',
  project: 'delivery',
  issue: 'delivery',
  deliverable: 'delivery',
  decision: 'delivery',
  milestone: 'delivery'
}

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

export interface EntityResolution {
  entity: Entity
  /** 'exact' on the canonical name, 'alias' on a registered alternative. */
  via: 'exact' | 'alias'
}

/**
 * Registry with deliberately unforgiving resolution.
 *
 * Entity resolution is where this system would most easily produce confident
 * nonsense, so there is no fuzzy matching: a mention resolves on an exact
 * normalised name or a registered alias, and an ambiguous mention resolves to
 * nothing at all. An observation attached to the wrong entity is worse than one
 * attached to none, and a caller that receives undefined can record the mention
 * as unlinked rather than guess.
 */
export class EntityRegistry {
  private readonly byId = new Map<string, Entity>()
  private readonly byName = new Map<string, Set<string>>()

  register(entity: Entity): void {
    const existing = this.byId.get(entity.id)
    const merged: Entity = existing === undefined ? entity : {
      ...existing,
      // Re-registration adds references and alternative names; it never renames
      // an entity or moves it between domains behind the caller's back.
      aliases: [...new Set([...existing.aliases, ...entity.aliases])],
      projectIds: [...new Set([...existing.projectIds, ...entity.projectIds])]
    }
    this.byId.set(merged.id, merged)
    for (const label of [merged.name, ...merged.aliases]) {
      const key = normalize(label)
      if (key === '') continue
      this.byName.set(key, (this.byName.get(key) ?? new Set()).add(merged.id))
    }
  }

  get(id: string): Entity | undefined {
    return this.byId.get(id)
  }

  /** Resolves a mention, or undefined when it is unknown or ambiguous. */
  resolve(mention: string, options?: { kind?: EntityKind }): EntityResolution | undefined {
    const key = normalize(mention)
    const candidateIds = [...(this.byName.get(key) ?? [])]
      .map((id) => this.byId.get(id)!)
      .filter((entity) => options?.kind === undefined || entity.kind === options.kind)
    if (candidateIds.length !== 1) return undefined
    const entity = candidateIds[0]!
    return { entity, via: normalize(entity.name) === key ? 'exact' : 'alias' }
  }

  /** Every entity a project references, whichever domain each one lives in. */
  forProject(projectId: string): Entity[] {
    return [...this.byId.values()]
      .filter(({ projectIds }) => projectIds.includes(projectId))
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  /** Projects that share an entity — how context carries across engagements. */
  projectsSharing(entityId: string): string[] {
    return [...(this.byId.get(entityId)?.projectIds ?? [])].sort()
  }

  inSpace(space: KnowledgeSpace): Entity[] {
    return [...this.byId.values()].filter((entity) => entity.space === space)
      .sort((left, right) => left.id.localeCompare(right.id))
  }
}

/** Builds a person entity with the name forms meetings and tracker each use. */
export function personEntity(displayName: string, projectIds: string[], aliases: string[] = []): Entity {
  const slug = normalize(displayName).replace(/ /g, '-')
  return {
    id: `person:${slug}`, kind: 'person', name: displayName, space: DEFAULT_SPACE.person,
    aliases: [...new Set(aliases)], projectIds
  }
}
