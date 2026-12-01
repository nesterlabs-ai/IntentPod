import type { BoardAdapter, ProjectBinding } from '@nester/delivery'
import { DeliveryError } from '@nester/delivery'

/** The coordinator's FeatureRecord is the Pod board. No second task store or worker runtime. */
export function withPodBoard(external:BoardAdapter):BoardAdapter {
  const native=(project:ProjectBinding)=>project.board.provider==='pod'
  const unsupported=()=>{throw new DeliveryError('pod_task_boundary','Pod task mutations must use the coordinator workflow',409)}
  return {
    ...(external.syncDelivery?{syncDelivery:async (input:Parameters<NonNullable<BoardAdapter['syncDelivery']>>[0])=>native(input.project)?unsupported():external.syncDelivery!(input)}:{}),
    ...(external.ensureIteration?{ensureIteration:async (input:Parameters<NonNullable<BoardAdapter['ensureIteration']>>[0])=>native(input.project)?unsupported():external.ensureIteration!(input)}:{}),
    checkAccess:async input=>native(input.project)?Boolean(input.project.memberIds?.includes(input.actorId)):external.checkAccess(input),
    getTask:async input=>native(input.project)?null:external.getTask(input),
    createTask:async input=>native(input.project)?unsupported():external.createTask(input),
    updateTask:async input=>native(input.project)?unsupported():external.updateTask(input),
    addComment:async input=>native(input.project)?unsupported():external.addComment(input),
    ...(external.getContext?{getContext:async (input:Parameters<NonNullable<BoardAdapter['getContext']>>[0])=>native(input.project)?[]:external.getContext!(input)}:{})
  }
}
