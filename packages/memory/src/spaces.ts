import { DeliveryError, requiredText } from './primitives.js'

export interface SpaceMember { email: string; role: 'reader' | 'editor' | 'owner' }
export interface KnowledgeSpace {
  id: string
  kind: 'space'
  name: string
  members: SpaceMember[]
  revision: number
}
export const normalizeSpaceEmail = (value: unknown): string => {
  const email = requiredText(value, 'member.email', 254).toLowerCase()
  if (!/^[^\s@:\u0000-\u001f]+@[^\s@:\u0000-\u001f]+\.[^\s@:\u0000-\u001f]+$/.test(email)) throw new DeliveryError('invalid_email', 'Use a complete member email address.', 400)
  return email
}
export function validateSpace(value: KnowledgeSpace): KnowledgeSpace {
  const id = requiredText(value?.id, 'space.id', 100)
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(id) || ['constructor', 'prototype', '__proto__'].includes(id)) throw new DeliveryError('invalid_space', 'Use a unique knowledge-base reference containing letters, numbers, underscores or hyphens.', 400)
  const name = requiredText(value?.name, 'space.name', 500)
  if (!Array.isArray(value?.members) || value.members.length < 1 || value.members.length > 1000) throw new DeliveryError('invalid_space', 'A knowledge base requires explicit members and an owner.', 400)
  const members = value.members.map(member => {
    if (!['reader', 'editor', 'owner'].includes(member?.role)) throw new DeliveryError('invalid_space_role', 'Choose reader, editor or owner.', 400)
    return { email: normalizeSpaceEmail(member.email), role: member.role }
  })
  if (!members.some(member => member.role === 'owner') || new Set(members.map(member => member.email)).size !== members.length) throw new DeliveryError('invalid_space', 'Members must be unique and include at least one owner.', 400)
  return { id, kind: 'space', name, members, revision: value.revision }
}
export function spaceAccess(space: KnowledgeSpace, actorId: string, action: string): boolean {
  if (typeof actorId !== 'string' || !actorId.startsWith('member:')) return false
  const member = space.members.find(member => `member:${member.email}` === actorId)
  return !!member && (action === 'read' || action === 'propose' && member.role !== 'reader' || action === 'control' && member.role === 'owner')
}
