import type { PersonalChatMessage } from './telegram-chat.js'
export interface TelegramTurn {
  id: string
  chatId: string
  userId: string
  text: string
  callbackData?: string
  replyTo?: string
  lease?: import('@nester/workflow-store').WorkflowLease
}
export interface ProjectChatGuard {
  chatId: string
  projectId: string
  actorId: string
  policyRevision: string
  identityId: string
}
export interface TelegramButton {
  text: string
  callbackData?: string
  url?: string
}
export interface TelegramAnswer {
  modelTimedOut?: boolean
  resumedRequest?: string
  statusReceipt?: string
  text: string
  buttons?: TelegramButton[][]
  guards?: ProjectChatGuard[]
}
export interface TelegramConversation {
  reply(
    turn: TelegramTurn,
    history: PersonalChatMessage[]
  ): Promise<TelegramAnswer>
  authorize(guards: ProjectChatGuard[]): Promise<boolean>
  allowHistory?(chatId: string, guards: ProjectChatGuard[]): Promise<boolean>
  tick?(
    notify: (
      eventId: string,
      chatId: string,
      answer: TelegramAnswer
    ) => Promise<void>
  ): Promise<void>
}
