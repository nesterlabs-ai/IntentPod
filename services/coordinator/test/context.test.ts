import { describe, expect, it } from 'vitest'
import { boundProjectContext, HttpProjectContextProvider, type ProjectContextEvidence } from '../src/context.js'
import type { ProjectBinding } from '@nester/delivery'

const project = { id: 'pilot', board: { projectId: 'physical-project', workspaceId: 'workspace' } } as ProjectBinding
const record = { id: 'record-1', projectId: 'physical-project', allowedPrincipals: ['project:physical-project'], kind: 'document', title: 'Rules', text: 'Unquoted body must not become evidence', evidence: [{ evidenceId: 'record-1', sourceId: 'document-1', hulyProjectId: 'physical-project', hulyRevision: 'rev-1', quote: 'Approved invoice totals already include tax.', occurredAt: '2026-10-27T10:00:00Z', url: 'https://space.example.test/document/1' }] }
describe('authorized project context', () => {
  it('requests the exact native project and excludes records outside its project, permission and revision boundaries', async () => {
    let request: any
    const fetchClient = (async (_url: unknown, options: any) => { request = JSON.parse(options.body); return new Response(JSON.stringify({ records: [record, { ...record, id: 'other-project', projectId: 'different' }, { ...record, id: 'missing-authority', allowedPrincipals: [] }, { ...record, id: 'wrong-workspace', provenance: { workspaceId: 'different', revision: 'rev-1' } }, { ...record, id: 'no-revision', evidence: [{ ...record.evidence[0], hulyRevision: undefined }] }] })) }) as typeof fetch
    const provider = new HttpProjectContextProvider({ baseUrl: 'https://authority.example.test', secret: 'test-authority-secret-long-enough' }, fetchClient)
    const context = await provider.getContext(project)
    expect(request).toEqual({ projectId: 'physical-project' }); expect(context.entries).toHaveLength(1); expect(context.omittedCount).toBe(4)
    expect(context.entries[0]).toMatchObject({ id: 'record-1', projectId: 'pilot', revision: 'rev-1', text: record.evidence[0].quote, source: 'document-1' })
    expect(JSON.stringify(context)).not.toContain('Unquoted body')
  })
  it('bounds UTF-8 context as a whole, marks excerpts and reports omitted context', () => {
    const entries: ProjectContextEvidence[] = Array.from({ length: 30 }, (_, index) => ({ id: `record-${index}`, projectId: 'pilot', source: 'document', revision: '1', text: 'कुल राशि और business rule '.repeat(1000), kind: 'knowledge', status: 'current' }))
    const context = boundProjectContext('pilot', entries, { maxBytes: 4096, maxEntries: 3, maxEntryBytes: 2048 })
    expect(Buffer.byteLength(JSON.stringify(context))).toBeLessThanOrEqual(4096)
    expect(context.entries.length).toBeLessThanOrEqual(3); expect(context.entries[0].truncated).toBe(true); expect(context.entries[0].text).not.toContain('\uFFFD'); expect(context.omittedCount).toBeGreaterThan(0)
  })
  it('keeps authority failures and oversized responses visible rather than claiming no context exists', async () => {
    const failed = new HttpProjectContextProvider({ baseUrl: 'https://authority.example.test', secret: 'test-authority-secret-long-enough' }, (async () => new Response('{}', { status: 503 })) as typeof fetch)
    await expect(failed.getContext(project)).rejects.toMatchObject({ code: 'project_context_unavailable' })
    const oversized = new HttpProjectContextProvider({ baseUrl: 'https://authority.example.test', secret: 'test-authority-secret-long-enough', maxResponseBytes: 1024 }, (async () => new Response(JSON.stringify({ records: [{ ...record, text: 'x'.repeat(3000) }] }))) as typeof fetch)
    await expect(oversized.getContext(project)).rejects.toMatchObject({ code: 'project_context_too_large' })
  })
})
