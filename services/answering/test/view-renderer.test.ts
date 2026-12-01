import { describe, expect, it } from 'vitest'

import type { GroundedFact } from '../src/grounding.js'
import { renderVisualPlan } from '../src/view-renderer.js'

function projectFacts(evidenceId: string, project: string, total: number, items: Array<{ id: string; title: string; status: string; priority: string }>): GroundedFact[] {
  const facts: GroundedFact[] = [
    { factId: `${evidenceId}:project`, evidenceId, field: 'project', value: project },
    { factId: `${evidenceId}:total-count`, evidenceId, field: 'total_count', value: total },
    { factId: `${evidenceId}:pending-count`, evidenceId, field: 'pending_count', value: items.length }
  ]
  items.forEach((item, offset) => {
    const prefix = `${evidenceId}:item:${offset + 1}`
    facts.push(
      { factId: `${prefix}:identifier`, evidenceId, field: 'item_identifier', value: item.id },
      { factId: `${prefix}:title`, evidenceId, field: 'item_title', value: item.title },
      { factId: `${prefix}:status`, evidenceId, field: 'item_status', value: item.status },
      { factId: `${prefix}:priority`, evidenceId, field: 'item_priority', value: item.priority }
    )
  })
  return facts
}

const citation = (evidenceId: string, label: string, url = 'https://space.example.test/tracker/LEAD') => ({
  evidenceId, sourceId: `huly:tracker-project:${evidenceId}`, occurredAt: '2026-08-23T00:00:00.000Z', quote: label, displayLabel: label, url
})

describe('closed deterministic Slack visual renderer', () => {
  it('renders a compact table-like multi-project comparison from validated project facts', () => {
    const facts = [
      ...projectFacts('lead', 'Leadership', 18, [{ id: 'LEADE-8', title: 'Launch', status: 'In Progress', priority: 'Urgent' }]),
      ...projectFacts('guard', 'HARBOR', 5, [{ id: 'NGU-2', title: 'Review', status: 'Todo', priority: 'High' }])
    ]
    const rendered = renderVisualPlan(
      { mode: 'blocks', fallbackText: 'Leadership and HARBOR comparison.', visualSpec: { template: 'project_comparison' } },
      facts, [citation('lead', 'Space Tracker — Leadership'), citation('guard', 'Space Tracker — HARBOR')]
    )

    expect(rendered?.blocks?.map(({ type }) => type)).toEqual(['header', 'section', 'section', 'divider', 'context'])
    expect(JSON.stringify(rendered?.blocks)).toContain('*Project* | *Complete* | *Open*')
    expect(JSON.stringify(rendered?.blocks)).toContain('Leadership | 17/18 | 1')
    expect(JSON.stringify(rendered?.blocks)).toContain('HARBOR | 4/5 | 1')
  })

  it('fails closed on duplicate facts, zero totals, oversized content, and malformed templates', () => {
    const valid = projectFacts('lead', 'Leadership', 18, [{ id: 'LEADE-8', title: 'Launch', status: 'Todo', priority: 'Urgent' }])
    const plan = { mode: 'blocks' as const, fallbackText: 'fallback', visualSpec: { template: 'project_status' as const } }
    expect(renderVisualPlan(plan, [...valid, { ...valid[1]!, factId: 'duplicate-total' }], [citation('lead', 'Leadership')])).toBeUndefined()
    expect(renderVisualPlan(plan, projectFacts('zero', 'Zero', 0, []), [citation('zero', 'Zero')])).toBeUndefined()
    expect(renderVisualPlan(plan, projectFacts('huge', 'Huge', 2, [{ id: 'H-1', title: 'x'.repeat(3_000), status: 'Todo', priority: 'High' }]), [citation('huge', 'Huge')])).toBeUndefined()
    expect(renderVisualPlan({ ...plan, visualSpec: { template: 'unknown' } as never }, valid, [citation('lead', 'Leadership')])).toBeUndefined()
  })

  it('bounds long headers and never links an unsafe citation URL', () => {
    const facts = projectFacts('lead', `Leadership ${'x'.repeat(300)}`, 2, [{ id: 'LEADE-8', title: 'Launch', status: 'Todo', priority: 'Urgent' }])
    const rendered = renderVisualPlan(
      { mode: 'blocks', fallbackText: 'complete fallback', visualSpec: { template: 'project_status' } },
      facts, [citation('lead', 'Space Tracker — Leadership', 'javascript:alert(1)')]
    )
    const blocks = rendered?.blocks as Array<Record<string, any>>
    expect(blocks[0]?.text?.text.length).toBeLessThanOrEqual(150)
    expect(blocks.at(-1)?.elements[0]?.text).toBe('Source: Space Tracker — Leadership')
    expect(JSON.stringify(blocks)).not.toContain('javascript:')
    const foreign = renderVisualPlan(
      { mode: 'blocks', fallbackText: 'complete fallback', visualSpec: { template: 'project_status' } },
      facts, [citation('lead', 'Space Tracker — Leadership', 'https://token@tracker.example.test/tracker/LEAD')]
    )
    expect(JSON.stringify(foreign?.blocks)).not.toContain('token@')
  })
  it('links authorized tracker evidence hosted by the installing organization', () => {
    const facts = projectFacts('lead', 'Leadership', 2, [{ id: 'LEADE-8', title: 'Launch', status: 'Todo', priority: 'Urgent' }])
    const rendered = renderVisualPlan({ mode: 'blocks', fallbackText: 'status', visualSpec: { template: 'project_status' } }, facts, [citation('lead', 'Project tracker', 'https://tracker.acme.example/issue/8')])
    expect(JSON.stringify(rendered?.blocks)).toContain('https://tracker.acme.example/issue/8')
  })
})
