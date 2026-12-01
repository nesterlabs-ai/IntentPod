import {enhanceFieldHelp,infoHelp} from './help.js'
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]))
const statuses = { pending: 'Pending operator review', awaiting_provider_approval: 'Awaiting provider approval', awaiting_admin: 'Awaiting provider approval', operator_reviewed: 'Reviewed by operator', approved: 'Installation attempt allowed · provider approval not granted', declined: 'Declined', resolved: 'Resolved' }
export function safeInvitationLink(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : '' } catch { return '' }
}
export function renderMembersHtml(model) {
  const invitations = model.invitations ?? [], requests = model.requests ?? [],names=new Map((model.projects??[]).map(project=>[project.id,project.name??project.id]))
  return `<div class="card-header"><div><h2 class="card-title">Invite your team</h2><p class="card-subtitle">Add people to a knowledge base or their project board first. Create a private invitation for the same email and share its link yourself. Members only need a browser.</p></div><span class="badge">Operator controls</span></div>${model.available === false ? `<div class="notice warn" role="status">${escape(model.message ?? 'Start the member portal before creating invitations.')}</div>` : ''}${model.error ? `<div class="notice error" role="alert">${escape(model.error)}</div>` : ''}${model.projects?.length?`<form data-member-invitation><fieldset class="wizard-fields" ${model.busy ? 'disabled' : ''}><div class="fields two"><div class="field"><label for="member-invite-email">Member email</label><input id="member-invite-email" name="email" type="email" autocomplete="email" required placeholder="teammate@your-company.com" value="${escape(model.draft?.email ?? '')}"></div><div class="field"><label for="member-invite-expiry">Invitation expires in</label><select id="member-invite-expiry" name="expiresInHours"><option value="24">24 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></div></div><div class="field top-gap"><div class="field-heading"><span class="field-label" id="member-project-label">Knowledge bases and projects</span>${infoHelp('Invitation access','Select the knowledge bases or projects this invitation may open. The person also needs current membership in each selected knowledge base or tracker project. Set knowledge-base membership before creating the invitation.')}</div><div class="people-list" role="group" aria-labelledby="member-project-label">${(model.projects ?? []).map((project) => `<label class="person-option"><input type="checkbox" name="projectIds" value="${escape(project.id)}" ${model.draft?.projectIds?.includes(project.id) ? 'checked' : ''}><span>${escape(project.name ?? project.id)}</span></label>`).join('') || '<p class="field-hint">Create a knowledge base or link a project before inviting members.</p>'}</div><small>Invitation scope limits visibility. Current project membership is checked independently before each protected action.</small></div><div class="connection-actions"><button class="button primary" type="submit" ${!model.projects?.length || model.busy || model.available === false ? 'disabled' : ''}>Create private invitation</button><button class="button ghost" type="button" data-members-refresh ${model.busy ? 'disabled' : ''}>Refresh</button></div></fieldset></form>`:'<div class="notice compact"><p>Create a knowledge base or connect a project before inviting your team.</p><div class="connection-actions"><button class="button primary" type="button" data-nav="knowledge-bases">Create a knowledge base</button><button class="button secondary" type="button" data-nav="projects">Connect a project</button></div></div>'}${model.invitationUrl ? `<div class="notice"><strong>Copy this invitation now.</strong> The invitation secret is shown once. Share it privately with the named member; NesterAI does not send an email.<div class="field top-gap"><label for="new-member-link">Private invitation link</label><input id="new-member-link" type="text" readonly value="${escape(model.invitationUrl)}"></div><div class="connection-actions"><button class="button secondary small" type="button" data-copy-member-link>Copy invitation</button></div></div>` : ''}<details class="advanced" ${invitations.length ? 'open' : ''}><summary>Invitations · ${invitations.length}</summary><ul class="check-list">${invitations.map((invitation) => `<li class="check-row"><div class="check-label"><strong>${escape(invitation.email)}</strong><span>${escape((invitation.projectIds ?? []).map(id=>names.get(id)??id).join(', '))} · ${escape(invitation.status ?? (invitation.revokedAt ? 'revoked' : invitation.usedAt ? 'accepted' : 'pending'))}${invitation.expiresAt ? ` · expires ${escape(new Date(invitation.expiresAt).toLocaleString())}` : ''}</span></div>${!invitation.revokedAt && !['revoked', 'expired'].includes(invitation.status) ? `<button class="button secondary small" type="button" data-revoke-member="${escape(invitation.id)}" ${model.busy ? 'disabled' : ''}>Revoke</button>` : ''}</li>`).join('') || '<li class="field-hint top-gap">No invitations have been created.</li>'}</ul></details><details class="advanced" ${requests.length ? 'open' : ''}><summary>Member requests · ${requests.length}</summary><p class="field-hint top-gap">These records support your review. “Allow installation attempt” grants a short NesterAI permission to this named member; it does not grant organization administrator approval. Mark “Awaiting provider approval” only after submitting a real provider request. “Resolved” requires verification by the service; recording a request does not grant Slack or board access.</p><ul class="check-list">${requests.map((request) => `<li class="check-row"><div class="check-label"><strong>${escape(request.email ?? request.memberEmail ?? 'Member')} · ${escape(request.provider ?? request.kind ?? request.type ?? 'access')}</strong><span>${escape(request.projectId ?? '')} · ${escape(statuses[request.status] ?? request.status ?? 'Pending operator review')}</span>${request.message ? `<span>${escape(request.message)}</span>` : ''}<div class="connection-actions">${request.provider === 'slack' ? `<button class="button secondary small" type="button" data-member-request="${escape(request.id)}" data-request-status="approved" ${model.busy || request.status === 'resolved' ? 'disabled' : ''}>Allow installation attempt</button>` : ''}<button class="button secondary small" type="button" data-member-request="${escape(request.id)}" data-request-status="awaiting_admin" ${model.busy || request.status === 'resolved' ? 'disabled' : ''}>Provider request submitted</button><button class="button secondary small" type="button" data-member-request="${escape(request.id)}" data-request-status="declined" ${model.busy || request.status === 'resolved' ? 'disabled' : ''}>Decline</button><button class="button secondary small" type="button" data-member-request="${escape(request.id)}" data-request-status="resolved" ${model.busy || request.status === 'resolved' ? 'disabled' : ''}>Verify and resolve</button></div></div></li>`).join('') || '<li class="field-hint top-gap">No member requests need review.</li>'}</ul></details>`
}

/** Mount an isolated operator component. api is the existing authenticated setup API client. */
export function renderMembersPanel({ projects = [], api }) {
  if (typeof document === 'undefined') throw new Error('The member panel needs a document.')
  const container = document.createElement('section')
  container.className = 'card'; container.id = 'member-onboarding'; container.setAttribute('aria-label', 'Member invitations and requests')
  const controller = initMembersPanel({ container, projects, api })
  container.memberController = controller
  return container
}

export function initMembersPanel({ container, projects = [], api }) {
  let model = { projects, invitations: [], requests: [], busy: false, error: '', invitationUrl: '' }, disposed = false
  const paint = () => { if (!disposed) {container.innerHTML = renderMembersHtml(model);enhanceFieldHelp(container)} }
  const refresh = async () => {
    const result = await api('/members/state')
    model = { ...model, available: result.available, message: result.message, slackInstallation: result.slackInstallation, invitations: result.invitations ?? [], requests: result.requests ?? [], projects: result.projects ?? model.projects }; paint()
  }
  const perform = async (action) => {
    if (model.busy || disposed) return
    model = { ...model, busy: true, error: '' }; paint()
    try { await action() } catch (error) { model.error = error.message ?? 'This member action could not be completed. Retry after checking the member service.' }
    finally { model.busy = false; paint() }
  }
  const submit = (event) => {
    if (!event.target.matches('[data-member-invitation]')) return
    event.preventDefault()
    const data = new FormData(event.target), email = String(data.get('email') ?? '').trim(), projectIds = data.getAll('projectIds').map(String), expiresInHours = Number(data.get('expiresInHours'))
    model.draft = { email, projectIds, expiresInHours }
    void perform(async () => {
      if (!email || !projectIds.length) throw new Error('Enter the member’s email and select at least one knowledge base or project.')
      model.invitationUrl = ''
      const result = await api('/members/invitations', { method: 'POST', body: { email, projectIds, expiresInHours } })
      const link = safeInvitationLink(result.inviteUrl ?? result.invitationUrl ?? result.url ?? result.invitation?.url)
      if (!link) throw new Error('The member service did not return a valid invitation link. Revoke that invitation before creating another.')
      model.invitationUrl = link; model.draft = undefined; await refresh()
    })
  }
  const click = (event) => {
    const button = event.target.closest('button')
    if (!button || button.disabled) return
    if (button.hasAttribute('data-apply-slack')) void perform(async () => { await api('/members/slack/apply', { method: 'POST', body: {} }); model.applyMessage = 'Slack connection saved to this installation’s private configuration. Redeploy from Review & deploy, then verify the real provider and inbound message flow.'; await refresh() })
    if (button.hasAttribute('data-members-refresh')) void perform(refresh)
    if (button.hasAttribute('data-copy-member-link')) navigator.clipboard.writeText(model.invitationUrl).then(() => { button.textContent = 'Copied' }).catch(() => { const input = container.querySelector('#new-member-link'); input?.focus(); input?.select() })
    if (button.dataset.revokeMember) void perform(async () => { await api(`/members/invitations/${encodeURIComponent(button.dataset.revokeMember)}/revoke`, { method: 'POST', body: {} }); model.invitationUrl = ''; await refresh() })
    if (button.dataset.memberRequest) void perform(async () => { await api(`/members/requests/${encodeURIComponent(button.dataset.memberRequest)}/status`, { method: 'POST', body: { status: button.dataset.requestStatus, ...(button.dataset.requestStatus === 'approved' ? { capability: 'slack_install' } : {}) } }); await refresh() })
  }
  container.addEventListener('submit', submit); container.addEventListener('click', click); paint(); void perform(refresh)
  return { refresh: () => perform(refresh), setProjects(next) { model.projects = next; paint() }, dispose() { disposed = true; container.removeEventListener('submit', submit); container.removeEventListener('click', click) } }
}
