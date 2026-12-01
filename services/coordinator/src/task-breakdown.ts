import { DeliveryError } from '@nester/delivery'

export interface PlannedTask {
  key: string
  phase: string
  title: string
  description: string
  acceptanceCriteria: string[]
  dependsOn: string[]
}

function invalid(reason: string): never {
  throw new DeliveryError('invalid_conversation_brief', 'The task breakdown needs revision. ' + reason, 422)
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

function textList(value: unknown, maxItems: number, maxLength: number): value is string[] {
  return Array.isArray(value) && value.length <= maxItems && value.every(item => boundedText(item, maxLength))
    && new Set(value.map(item => item.trim())).size === value.length
}

function parseTask(value: unknown): PlannedTask {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('Each task must be an object.')
  const task = value as Record<string, unknown>
  const fields = ['key', 'phase', 'title', 'description', 'acceptanceCriteria', 'dependsOn']
  if (Object.keys(task).some(key => !fields.includes(key))) return invalid('Use only the proposed task fields.')
  const { key, phase, title, description, acceptanceCriteria, dependsOn } = task
  if (typeof key !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(key)) return invalid('Give each task a short lowercase key.')
  if (!boundedText(phase, 80) || !boundedText(title, 160) || !boundedText(description, 1200))
    return invalid('Give each task a phase, title and deliverable.')
  if (!textList(acceptanceCriteria, 6, 400) || !acceptanceCriteria.length) return invalid('Give each deliverable observable checks.')
  if (!textList(dependsOn, 11, 48)) return invalid('List each prerequisite key once.')
  return { key, phase, title, description, acceptanceCriteria, dependsOn }
}

// Resolve local plan keys before creating any project records.
export function orderedTasks(input: unknown): PlannedTask[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 12)
    return invalid('Use 2–12 independently reviewable tasks for a multi-task plan.')
  const tasks = input.map(parseTask)
  const keys = new Set(tasks.map(task => task.key))
  if (keys.size !== tasks.length) return invalid('Give every task a unique key.')
  if (tasks.some(task => task.dependsOn.some(key => !keys.has(key)))) return invalid('Dependencies must refer to tasks in this plan.')

  const result: PlannedTask[] = []
  const done = new Set<string>()
  while (result.length < tasks.length) {
    const ready = tasks.find(task => !done.has(task.key) && task.dependsOn.every(key => done.has(key)))
    if (!ready) return invalid('The dependency chain contains a cycle.')
    result.push(ready)
    done.add(ready.key)
  }
  return result
}

export function describeTask(task: PlannedTask): string {
  const waits = task.dependsOn.length ? '\nAfter: ' + task.dependsOn.join(', ') : ''
  return `${task.phase} · ${task.title} [${task.key}]\n${task.description}\n${task.acceptanceCriteria.map(item => '• ' + item).join('\n')}${waits}`
}
