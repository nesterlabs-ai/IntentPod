import { describe, expect, it } from 'vitest'
import { scopeHash, validateScope, validateProject, type ProjectBinding, type FeatureScope } from '../src/index.js'
const scope: FeatureScope = { title: 'Search', description: 'Proposed filtered search', acceptanceCriteria: ['Only matching records are shown'], sources: [{ id: 's1', source: 'meeting' }] }
describe('delivery contracts', () => {
  it('binds the approval hash to criteria, source revisions and dependencies', () => {
    expect(scopeHash(scope)).not.toBe(scopeHash({ ...scope, acceptanceCriteria: ['All records are shown'] }))
    expect(scopeHash(scope)).not.toBe(scopeHash({ ...scope, sources: [{ id: 's1', source: 'meeting', revision: '2' }] }))
    expect(scopeHash(scope)).not.toBe(scopeHash({ ...scope, dependencies: ['other-feature'] }))
  })
  it('rejects unsupported scope and duplicate criteria before workflow mutation', () => {
    expect(() => validateScope({ ...scope, sources: [] })).toThrow('originating evidence')
    expect(() => validateScope({ ...scope, acceptanceCriteria: ['same', 'same'] })).toThrow('unique')
    expect(validateScope(scope)).toEqual(scope)
  })
  it('bounds the actual execution context while preserving multilingual evidence and stripping unapproved fields', () => {
    const clean = validateScope({ ...scope, description: 'कुल राशि export करें', unapprovedInstruction: 'change unrelated repositories' })
    expect(clean.description).toBe('कुल राशि export करें'); expect('unapprovedInstruction' in clean).toBe(false)
    expect(() => validateScope({ ...scope, acceptanceCriteria: Array.from({ length: 100 }, (_, index) => `${index}: ${'criterion '.repeat(100)}`) })).toThrow('scope context exceeds')
  })
})

it('keeps local execution bindings canonical without requiring a hosted Git repository',()=>{
 const path='/installation/repositories/studio'
 const project:ProjectBinding={id:'studio',name:'Studio',board:{provider:'pod',workspaceId:'intentpod',projectId:'studio'},repository:{url:path,localPath:path,workspacePath:'/workspaces/studio',baseBranch:'main',baseRevision:'a'.repeat(40)},execution:{profile:'sarah',maxRuntimeSeconds:3600,maxRetries:2},communication:{provider:'portal',channelId:'portal:studio'},memberIds:[],approverIds:[],reviewerIds:[],releaseApproverIds:[],policyRevision:'1'}
 expect(validateProject(project)).toEqual(project)
 expect(()=>validateProject({...project,repository:{...project.repository,url:'https://git.example.test/studio.git'}})).toThrow('local projects require')
 expect(()=>validateProject({...project,repository:{...project.repository,workspacePath:'/workspaces/other'}})).toThrow('local projects require')
})
