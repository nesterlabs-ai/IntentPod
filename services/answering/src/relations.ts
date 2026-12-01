/**
 * Typed edges between entities, and bounded traversal over them.
 *
 * "What blocks the Sep 30 delivery" is not a search. The answer is a path:
 * a milestone depends on a deliverable, which depends on an issue, which is
 * blocked. Retrieval cannot find that because no single record contains it —
 * it exists only in the relationships between records.
 *
 * Edges are canonical statements carrying their own provenance. Any adjacency
 * structure built over them is a projection and can be rebuilt.
 */

export type RelationKind =
  | 'discussed-in'
  | 'owns'
  | 'depends-on'
  | 'blocks'
  | 'delivers'
  | 'supersedes'

export interface Relation {
  from: string
  to: string
  kind: RelationKind
  /** ISO-8601 instant the relationship was asserted. */
  observedAt: string
  evidenceId?: string
}

export interface TraversalStep {
  relation: Relation
  /** The entity this step reached. Carried explicitly: which end of the edge is
   *  new cannot be inferred from the starting node beyond the first hop. */
  entityId: string
  /** Hops from the starting entity, beginning at 1. */
  depth: number
}

export interface TraversalOptions {
  kinds?: RelationKind[]
  /** Hard ceiling on hops. Traversal is always bounded; there is no unlimited mode. */
  maxHops?: number
  /** Follow edges pointing at the start as well as away from it. */
  undirected?: boolean
}

const DEFAULT_MAX_HOPS = 3

export class RelationGraph {
  private readonly out = new Map<string, Relation[]>()
  private readonly inbound = new Map<string, Relation[]>()

  add(relation: Relation): void {
    // A repeated assertion of the same edge is one edge; the earliest observation
    // stands, so re-ingesting a meeting does not make a relationship look newer
    // than the moment it was actually stated.
    const existing = this.out.get(relation.from) ?? []
    const duplicate = existing.find((candidate) => candidate.to === relation.to && candidate.kind === relation.kind)
    if (duplicate) {
      if (relation.observedAt < duplicate.observedAt) duplicate.observedAt = relation.observedAt
      return
    }
    this.out.set(relation.from, [...existing, relation])
    this.inbound.set(relation.to, [...(this.inbound.get(relation.to) ?? []), relation])
  }

  edgesFrom(entityId: string, kinds?: RelationKind[]): Relation[] {
    const edges = this.out.get(entityId) ?? []
    return kinds === undefined ? [...edges] : edges.filter(({ kind }) => kinds.includes(kind))
  }

  edgesTo(entityId: string, kinds?: RelationKind[]): Relation[] {
    const edges = this.inbound.get(entityId) ?? []
    return kinds === undefined ? [...edges] : edges.filter(({ kind }) => kinds.includes(kind))
  }

  /**
   * Breadth-first walk from one entity, bounded in hops and cycle-safe.
   *
   * Returns steps in the order encountered, so the caller can render a chain
   * rather than an unordered set.
   */
  traverse(start: string, options: TraversalOptions = {}): TraversalStep[] {
    const maxHops = Math.max(1, Math.min(options.maxHops ?? DEFAULT_MAX_HOPS, 6))
    const seen = new Set<string>([start])
    const steps: TraversalStep[] = []
    let frontier = [start]

    for (let depth = 1; depth <= maxHops && frontier.length > 0; depth += 1) {
      const next: string[] = []
      for (const node of frontier) {
        const edges = options.undirected === true
          ? [...this.edgesFrom(node, options.kinds), ...this.edgesTo(node, options.kinds)]
          : this.edgesFrom(node, options.kinds)
        for (const relation of edges) {
          const other = relation.from === node ? relation.to : relation.from
          if (seen.has(other)) continue
          seen.add(other)
          steps.push({ relation, entityId: other, depth })
          next.push(other)
        }
      }
      frontier = next
    }
    return steps
  }

  /** Entities reachable from a start, excluding the start itself. */
  reachable(start: string, options?: TraversalOptions): string[] {
    return [...new Set(this.traverse(start, options).map(({ entityId }) => entityId))]
  }

  /**
   * What stands in the way of an entity being finished.
   *
   * Follows dependency and blocking edges inward: the things this waits on,
   * rather than the things waiting on it.
   */
  blockers(entityId: string, maxHops = DEFAULT_MAX_HOPS): TraversalStep[] {
    return this.traverse(entityId, { kinds: ['depends-on', 'blocks'], maxHops })
  }
}
