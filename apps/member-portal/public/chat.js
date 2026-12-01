const h = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))

const safeLink = value => { try { const url = new URL(value, location.origin); return ['https:', 'http:'].includes(url.protocol) ? url.href : '' } catch { return '' } }

const inline = text => h(text).replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<strong>$1</strong>')
/** Plain text with paragraphs, bullet and numbered lists, line breaks and **bold** preserved. Everything is escaped first. */
function formatted(text) {
  return String(text).split(/\n{2,}/).map(block => {
    const groups = []
    for (const line of block.split('\n')) {
      const bullet = /^\s*[•\-*]\s+(.*)$/.exec(line), numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line)
      const kind = bullet ? 'ul' : numbered ? 'ol' : 'p', content = bullet?.[1] ?? numbered?.[1] ?? line
      if (groups.at(-1)?.kind === kind) groups.at(-1).lines.push(content); else groups.push({ kind, lines: [content] })
    }
    return groups.map(group => group.kind === 'p' ? `<p>${group.lines.map(inline).join('<br>')}</p>` : `<${group.kind}>${group.lines.map(line => `<li>${inline(line)}</li>`).join('')}</${group.kind}>`).join('')
  }).join('')
}

function actions(entry, latest) {
  if (!entry.buttons?.length) return ''
  const buttons = entry.buttons.flat().map(button => {
    if (button.url) { const href = safeLink(button.url); return href ? `<a class="kn-suggestion" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(button.text)}</a>` : '' }
    return latest ? `<button class="kn-suggestion" type="button" data-chat-action="${h(button.action)}" data-chat-label="${h(button.text)}">${h(button.text)}</button>` : ''
  }).join('')
  return buttons ? `<div class="kn-suggestions chat-actions">${buttons}</div>` : ''
}

const bot = (name, body, label = '') => `<div class="kn-msg bot${label ? ' notice-msg' : ''}"><span class="kn-avatar" aria-hidden="true">${h(name.slice(0, 1))}</span><div class="kn-bubble"><p class="kn-msg-meta">${h(name)}${label ? ` · <span class="chat-update">${h(label)}</span>` : ''}</p>${body}</div></div>`
const user = text => `<div class="kn-msg user"><div class="kn-bubble">${formatted(text)}</div></div>`

/** Updates the assistant sent on its own that arrived after the member last opened chat. */
export function unseenUpdates(model) {
  const seen = model.chat?.seenAt ?? ''
  return (model.chat?.entries ?? []).filter(entry => entry.notice && !entry.hidden && entry.at > seen).length
}

export function chatAvailable(model) {
  const enabled = model.capabilities?.enabled
  return (!enabled || enabled.includes('development')) && !model.customer
}

/** The member's conversation with the assistant, using the open project as context. */
export function renderAssistantChat(model) {
  const name = model.assistantName || 'NesterAI'
  const project = model.projects?.find(item => item.id === model.selectedProjectId)
  const development = project && project.kind !== 'space' && project.capabilities?.development !== false
  const entries = model.chat?.entries ?? [], pending = model.chat?.pending
  const lastActionable = [...entries].reverse().find(entry => entry.buttons?.length)?.id
  const welcome = bot(name, `<p>Hi! Tell me what you want to build${development ? ` in <strong>${h(project.name)}</strong>` : ''}, and I’ll turn it into a draft brief. I can also report progress, propose work for Sarah once your project’s approvals allow it, and answer questions about recorded work.</p><p class="muted">No Telegram or Slack needed. Sarah’s questions, approval requests and progress for this project arrive here too.</p><div class="kn-suggestions">${[['What’s the status of this project?', 'What’s the status of this project?'], ['Show my current draft', '/brief'], ['What can you do?', '/help']].map(([label, text]) => `<button class="kn-suggestion" type="button" data-chat-send="${h(text)}">${h(label)}</button>`).join('')}</div>`)
  const thread = entries.map(entry => (entry.notice ? '' : user(entry.text)) + bot(name, entry.hidden ? `<p class="muted">${h(entry.answer)}</p>` : formatted(entry.answer) + actions(entry, entry.id === lastActionable) + (entry.timedOut ? `<div class="kn-suggestions"><button class="kn-suggestion" type="button" data-chat-send="continue">Retry</button></div>` : ''), entry.notice ? 'Project update' : '')).join('')
  const waiting = pending ? user(pending.label) + bot(name, '<p class="kn-typing" aria-label="Thinking">Thinking<span>.</span><span>.</span><span>.</span></p>') : ''
  const notice = model.chat?.error ? `<div class="notice error" role="alert">${h(model.chat.error)}</div>` : ''
  return `<section id="chat" class="card kn-chat-card" aria-labelledby="chat-heading">
<div class="kn-chat-head"><div><p class="prior-label">Chat with ${h(name)}</p><h1 id="chat-heading">${development ? h(project.name) : 'Choose a project'}</h1></div></div>
${development ? '' : '<p class="notice warn">Choose a development project above. Chat uses it as context for drafts, status and approvals.</p>'}
<div class="kn-thread chat-thread" role="log" aria-live="polite" aria-label="Conversation with ${h(name)}">${model.chat?.loaded === false ? '<p class="muted">Loading your conversation…</p>' : welcome + thread + waiting}</div>
${notice}
<form data-chat-form class="kn-composer"><div class="kn-composer-row"><label class="visually-hidden" for="chat-message">Message to ${h(name)}</label><textarea id="chat-message" name="message" rows="2" maxlength="4000" required placeholder="Describe what you want to build, or ask about progress…" ${pending || !development ? 'disabled' : ''}></textarea><button class="button primary" ${pending || !development ? 'disabled' : ''}>Send</button></div><p class="muted chat-hint">Enter sends · Shift+Enter adds a line. Drafts don’t start work; approvals still happen on the board.</p></form>
</section>`
}
