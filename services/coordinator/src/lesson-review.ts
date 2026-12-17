import { affectedWork, memoryHash, type CompanyLesson, type FeatureRecord, type ProjectBinding } from '@nester/delivery'
import type { WorkflowState } from '@nester/workflow-store'
import { publishedLessons } from './lessons.js'

// Require more than a single shared product term. Matching is local so opening a
// board never sends the brief or the lesson catalogue to a model.
const common = new Set('the and for from with into when then this that have are use using should must before after each every include verify check test user new add support ensure project task data work file page all can not more than'.split(' '))
function words(text: string) {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  return new Set(tokens.map(token => token.replace(/^([a-z]{3,}[^s])s$/, '$1')).filter(token => !common.has(token) && /\p{L}/u.test(token)))
}

function lessonCandidates(state: WorkflowState) {
  return publishedLessons(state.lifecycle)
    .filter(item => item.confidence !== 'contested' && item.projectCount > 0)
    .map(item => ({ item, title: words(item.title), terms: words(item.title + ' ' + item.lesson) }))
}

function pending(state: WorkflowState, task: FeatureRecord) {
  return task.state === 'awaiting_approval' && !task.startAuthorization && !task.plan?.queuedBy &&
    !task.boardConflictFingerprint && !task.assignmentIds.length && !task.approvals.length &&
    !Object.values(state.lifecycle?.gateApprovals ?? {}).some(g => g.featureId === task.id && !g.invalidatedAt) &&
    !task.impactIds?.some(id => !state.lifecycle?.impacts[id]?.reconciled[task.id])
}

export function suggestLesson(state: WorkflowState, project: ProjectBinding, task: FeatureRecord, actorId: string,
  candidates = lessonCandidates(state)) {
  if (!candidates.length || !project.approverIds.includes(actorId) || task.projectId !== project.id ||
      !task.boardTaskId || !pending(state, task) || (task.hermesMirrorRequired && !task.hermesCardId) ||
      state.lifecycle?.lessonUses?.[task.id]?.scopeHash === task.currentScopeHash) return
  const scope = task.scopes.find(s => s.hash === task.currentScopeHash)!.scope
  if (scope.acceptanceCriteria.length >= 100) return
  const brief = words([scope.title, scope.description, ...scope.acceptanceCriteria].join(' '))
  let best: CompanyLesson | undefined, score = 0
  for (const { item, title, terms } of candidates) {
    const overlap = [...terms].filter(term => brief.has(term))
    if (overlap.length < 2 || !overlap.some(term => title.has(term))) continue
    if (scope.acceptanceCriteria.some(check => check.toLowerCase().includes(item.lesson.toLowerCase()))) continue
    const rank = overlap.length + overlap.filter(term => title.has(term)).length
    if (rank > score) { best = item; score = rank }
  }
  if (!best) return
  // This shortcut is exclusively for proposals. Never invalidate authorized
  // downstream work or splice a new scope into a partially started plan.
  const plan = task.plan && state.taskPlans?.[task.plan.id]
  if (task.plan && (!plan || plan.projectId !== project.id || !plan.tasks.some(ref => ref.id === task.id) ||
      plan.tasks.some(ref => state.features[ref.id]?.currentScopeHash !== ref.scopeHash || !pending(state, state.features[ref.id])))) return
  const affected = affectedWork(Object.values(state.features), project.id, [task.id, task.currentScopeHash])
  if (affected.featureIds.some(id => !pending(state, state.features[id]))) return
  const { id, title, lesson, outcome, projectCount } = best
  const digest = memoryHash([project.id, project.policyRevision, actorId, task.id, task.scopes.length, task.currentScopeHash, plan ?? null, best])
  return { featureId: task.id, scopeHash: task.currentScopeHash, digest, id, title, lesson, outcome, projectCount }
}

export function lessonReview(state: WorkflowState, project: ProjectBinding, tasks: FeatureRecord[], actorId: string) {
  const candidates = project.approverIds.includes(actorId) ? lessonCandidates(state) : []
  const suggestions = tasks.flatMap(task => suggestLesson(state, project, task, actorId, candidates) ?? [])
  const uses = tasks.flatMap(task => {
    const use = state.lifecycle?.lessonUses?.[task.id]
    if (!use || use.scopeHash !== task.currentScopeHash) return []
    const acceptance = task.acceptances.find(a => !a.invalidatedAt && a.scopeHash === use.scopeHash)
    const check = acceptance?.criteria.find(c => c.criterion === use.criterion && c.passed)
    const verified = acceptance && check ? { codeRevision: acceptance.codeRevision, actorId: acceptance.actorId, evidence: check.evidence } : undefined
    return [{ featureId: task.id, ...use, verified }]
  })
  return { suggestions, uses }
}
