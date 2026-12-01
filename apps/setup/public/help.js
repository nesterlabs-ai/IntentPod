const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))

export const PAGE_HELP={
 coding:'Set up Sarah with Pod-managed Hermes, or find and connect an existing Hermes installation through its authenticated Pod bridge. A detected CLI is not a verified bridge. Existing settings and tasks are preserved.',
 dashboard:'The guide follows your saved capability selection. Knowledge-only and meetings-only setups do not require Sarah, a repository or a project board. Configure services in their linked tabs, return to continue, then verify and run first-use tests with an authorized member.',
 'knowledge-bases':'Project knowledge is created automatically with a connected project and uses that project’s name and board access. Choose Shared knowledge bases to create a separate named collection with its own members. Standalone knowledge bases use their own member list and work without a board. Both retain documents, notes and source-backed wiki pages in this Pod.',
 integrations:'Configure all external tools here: Jira, Space/Huly and other board MCP servers, Slack, Attendee, Google, Teams, email and source imports. Choose local Docker preparation, a server/cloud guide, or an existing service for Huly + MCP and the Attendee recorder. Preparation is separate from starting and verifying a service. Model accounts live in Models & agents.',
 'new-project':'Name your project. Pod creates a working folder; importing local files or connecting Git is optional. Add members now or later. The included Pod board works without Jira or Huly. To use an existing external board, connect it in Integrations first and select its project. Pod prepares project knowledge, NesterAI context and Sarah’s Hermes board without starting work.',
 'first-use':'Installed and connected services still need a real task test. Open the member portal for a source-cited document, permitted meeting or coding proposal with normal approvals. Results remain tied to current access and exact revisions.',
 projects:'Name a project and start with a new working folder, import local files or connect Git. Members can be added later. The shared Pod board is included. You can also connect an existing external board. Pod prepares project knowledge, NesterAI’s context and Sarah’s Hermes execution board. Preparation does not start coding. Current project membership controls access.',
 members:'First add someone to a knowledge base or link their tracker project. Then create a private invitation for that same email. Share the link yourself; this page does not send an email. Current membership is checked whenever they use Pod.',
 meetings:'This page shows upload and live-capture readiness and sets attendance policy. Configure the Attendee service, project key and signed callback in Integrations. Uploads work without Attendee; live attendance needs its verified API, public callback and a running Pod capture service.',
 models:'NesterAI reads sources and coordinates work. Sarah implements approved code changes through Hermes. They share model settings by default. Verification checks account and model access without running inference.',
 deploy:'Services is the ongoing runtime management page. Check actual container state, change capabilities and apply saved settings. Development installs managed Hermes and Sarah unless an existing bridge is configured. External Huly and Attendee installations have their own deployment steps under Integrations.',
 welcome:'Choose meetings, knowledge, development, or a combination. Setup checks the host running it, prepares the application, verifies your models and starts the selected services in Docker. Running setup on a server creates a separate installation on that server.'
}
const HELP={
 'mcp-config':'Paste an HTTP MCP connection object, or the common mcpServers object containing named servers with url and optional headers. Import fills this form without contacting the server. Keep literal credentials private; Pod does not execute stdio commands or resolve environment placeholders.',
 'mcp-server-name':'When mcpServers contains more than one entry, enter the exact key of the server to import. A single entry is selected automatically. Each board connection is saved and verified separately.',
 HULY_URL:'The browser address of your existing Space/Huly server. Use the installation your team already uses; select its actual projects after connecting.',
 HULY_MCP_URL:'The MCP endpoint for your existing Space/Huly server. Your tracker administrator provides this endpoint and its credential.',
 HULY_WORKSPACE:'The workspace identifier from your existing Space/Huly server, usually shown in its browser URL.',
 hulyUrl:'The address of your existing Space/Huly installation. Pod uses it for this connection; choose the intended workspace and project from that server.',
 'kb-name':'A display name your members will recognize, such as Company Handbook or Customer Support. You can change the name later.',
 'kb-id':'A permanent reference Pod uses to keep this knowledge base, its sources and membership together. Pod generates it automatically. You do not need an ID from Space/Huly. Renaming the knowledge base keeps this reference unchanged.',
 'kb-members':'Choose who may use this knowledge base. Saving this list sets access; create a private invitation for the same email in Members so the person can sign in. Removing someone ends their access on the next protected request.',
 'kb-email':'Use the exact email the person will use to sign in to the member portal. Create their invitation with this same email after saving the knowledge base.',
 'kb-role':'Owner: read, ask questions, add sources and review wiki conflicts or withdraw sources. Editor: read, ask questions and add sources. Reader: read and ask questions. At least one owner is required. The operator manages this membership list.',
 connectionId:'A short reference you choose for this connection, such as team-board. Pod uses it when linking projects. This is separate from the workspace or project ID supplied by your tracker.',
 endpoint:'The MCP server address for your existing tracker. Get it from the tracker administrator. It is usually different from the address you open to use the tracker in your browser.',
 bearerToken:'An existing credential for the MCP endpoint. Stored privately; leave blank to keep the saved value. It authenticates the endpoint and does not grant a person project membership.',
 headers:'Optional HTTP headers required by your MCP server, entered as a JSON object. They are stored privately and are never returned after saving.',
 hulyToken:'An existing automation account token from Space/Huly. This is separate from the MCP endpoint credential. Use an account with access to the intended projects.',
 hulyWorkspace:'The workspace identifier from your existing Space/Huly installation. Use the value supplied by that installation.',
 boardProjectId:'The project in your existing tracker. Use Discover and test board projects, then select the exact project you want Pod to work with.',
 workspaceId:'The workspace that owns the selected tracker project. Pod fills it from discovery when the MCP server provides it.',
 sourceMode:'Start a new project creates a persistent folder with local Git history. Import copies existing local files without modifying the original. Connect Git clones an existing repository with its history. GitHub is optional.',
 folder:'An absolute path on the machine running Pod. If Pod is on a cloud server, this is a folder on that server. Pod copies the current files; edits to the original after import are not synchronized automatically.',
 repository:'Only required when connecting an existing Git repository. For new work choose Start a new project; for files without Git choose Import an existing local folder. Use its HTTPS or SSH URL, or an absolute local path. Git credentials are managed separately; do not put secrets in the URL.',
 branch:'The Git branch that proposed work starts from. Pod records the exact code revision for each approved assignment.',
 approverIds:'Optional when creating a project. Add people allowed to approve scope and execution now, or later in Projects → Team and approval settings. Approval stays unavailable until a current member is assigned.',
 reviewerIds:'Optional when creating a project. Add independent reviewers now or later in Projects → Team and approval settings. Independent acceptance waits for an authorized reviewer; the implementer cannot accept their own work.',
 releaseApproverIds:'People allowed to record an authorized release. Defaults to scope approvers when left empty. Release is separate from implementation and acceptance.',
 policyRevision:'A new version label for changed project policy. Changing reviewed policy invalidates affected approvals so work can be reviewed again.',
 COORDINATOR_LLM_MODEL:'The model NesterAI uses to understand source material, build wiki pages and coordinate work. Choose a model available to your connected account.',
 SARAH_MODEL:'The model Sarah uses for approved code changes and engineering checks. It can share NesterAI’s model or use a separate configuration.',
 COORDINATOR_AUTH_MODE:'Choose API-key authentication for usage-based API billing, or sign in with an eligible ChatGPT subscription. Account limits and supported execution features depend on the selected mode.',
 SARAH_AUTH_MODE:'Choose how Sarah’s model requests are authenticated. API keys support enforced per-request monetary limits; subscription authentication uses your eligible account’s plan allowance.',
 MEMBER_PORTAL_PUBLIC_URL:'The address your team will use to open invitations and sign in. For a shared installation, use a reachable HTTPS address routed to the member portal.',
 ATTENDEE_BASE_URL:'The API address of your existing Attendee installation. Pod connects to that service for live capture; transcript uploads work independently.',
 ATTENDEE_API_KEY:'An API key from the Attendee project you want this Pod to use. Stored privately. It is not the key for your model provider.',
 MEETING_INGEST_PUBLIC_URL:'A public HTTPS address where Attendee can deliver meeting events. Route it to the Pod capture service before enabling live attendance.',
 ATTENDEE_WEBHOOK_SECRET:'The shared secret used to verify that meeting callbacks came from your Attendee installation. Configure the same secret in Attendee.',
 email:'The email this person will use to sign in. Their invitation and current knowledge-base or tracker membership must use the same identity.',
 expiresInHours:'How long the private invitation can be used. An expired or revoked invitation does not grant a new sign-in session.',
 actorId:'The identity of a currently authorized project approver. Entering an identity does not grant its authority; the service checks current project access.',
 revision:'A new version label for this policy change. The previous version and its approvals remain in history.',
 budget:'The total approved model budget for this project, in US dollars. Enforcement requires metered API-backed execution.',
 reserve:'The maximum model-cost reserve for one assignment, in US dollars. It must fit within the project budget.',
 hour:'The hour of day, from 0 to 23 UTC, when Pod prepares the project standup.',
 customers:'Email identities receiving customer-visible project information. Their current project access is checked separately.',
 team:'Advanced specialist configuration. Each entry names the role, Hermes profile, model, capacity and enabled state used for approved work.'
}

let tooltipSequence=0
export function infoHelp(label,description){
 const id=`setup-help-${++tooltipSequence}`
 return `<div class="field-help" data-field-help><button class="help-trigger" type="button" aria-label="About ${h(label)}" aria-describedby="${id}"><img src="/info.svg" alt="" width="18" height="18" aria-hidden="true"></button><div id="${id}" class="help-copy" role="tooltip" hidden><strong>${h(label)}</strong><p>${h(description)}</p></div></div>`
}
export function helpForField(control,label,hint=''){
 const key=control.dataset.helpKey??control.dataset.envField??control.dataset.secretField??control.dataset.projectField??control.dataset.connectionField??control.dataset.manualPeople??control.name
 if(HELP[key])return HELP[key]
 if(control.dataset.projectField==='id')return 'A permanent short reference you choose for this Pod project. The tracker’s existing project is selected separately under Board project.'
 if(control.dataset.connectionField==='id')return HELP.connectionId
 if(control.dataset.connectionField==='name')return 'A friendly name for this tracker connection, such as Company Space or Engineering Jira.'
 if(control.dataset.projectField==='name')return 'The project name shown to members in Pod. Choose a name your team will recognize.'
 if(control.dataset.modelAccount!==undefined)return 'Choose a previously connected account for this agent. Selecting an account keeps its existing provider permissions and plan limits.'
 if(hint.trim())return hint.trim()
 if(control.type==='password')return 'A credential from the service named in this field. Stored privately in this installation. Leave blank to keep an existing saved credential.'
 if(/json|routes|bindings/i.test(`${key} ${label}`))return 'An advanced configuration value. Use valid JSON matching the connected service’s settings. Keep credentials in their dedicated private fields.'
 if(control.type==='url')return 'The full address of the service you are connecting, including https://. Use the address supplied by that service or its administrator.'
 if(control.dataset.mcpArgumentMode!==undefined||control.dataset.mcpArgumentValue!==undefined)return 'Map this tool argument to the matching value Pod supplies for each task, project or member. Use a fixed value only when your MCP server requires it.'
 return 'This setting is saved for your Pod installation. Use the value supplied by the service you are configuring; leave optional fields empty when that integration is unused.'
}
let fieldSequence=0
/** Give existing and schema-generated controls the same labels, help and field layout. */
export function enhanceFieldHelp(root){
 const controls=new Map([...root.querySelectorAll('input,select,textarea')].filter(control=>control.id).map(control=>[control.id,control]))
 for(const label of root.querySelectorAll('label')){
  if(label.dataset.helpReady||label.closest('[data-field-help]'))continue
  const control=label.querySelector('input,select,textarea')??(label.htmlFor?controls.get(label.htmlFor):null)
  if(!control||['checkbox','radio','hidden'].includes(control.type))continue
  const caption=label.cloneNode(true);for(const child of caption.querySelectorAll('input,select,textarea'))child.remove()
  const title=caption.textContent.trim(),parent=label.parentElement
  const hint=parent.querySelector('small')?.textContent??''
  const description=helpForField(control,title,hint)
  if(!control.id)control.id=`setup-control-${++fieldSequence}`
  label.htmlFor=control.id;label.dataset.helpReady='true'
  let field=parent
  if(!parent.classList.contains('field')){field=document.createElement('div');field.className='field';parent.insertBefore(field,label);field.append(label)}
  if(label.contains(control))field.append(control)
  const heading=document.createElement('div');heading.className='field-heading';field.insertBefore(heading,label);heading.append(label);heading.insertAdjacentHTML('beforeend',infoHelp(title,description))
 }
}
export function bindHelpInteractions(root){
 const doc=root.ownerDocument??root,view=doc.defaultView
 let active=null,closeTimer
 const helpFor=target=>target?.closest?.('[data-field-help]')
 const hide=()=>{clearTimeout(closeTimer);if(active)active.querySelector('[role="tooltip"]').hidden=true;active=null}
 const show=help=>{
  clearTimeout(closeTimer)
  if(active!==help)hide()
  active=help
  const tooltip=help.querySelector('[role="tooltip"]'),trigger=help.querySelector('.help-trigger')
  tooltip.hidden=false
  const rect=trigger.getBoundingClientRect(),box=tooltip.getBoundingClientRect(),margin=12,gap=8
  const width=doc.documentElement.clientWidth,height=view.innerHeight
  const below=rect.bottom+gap,above=rect.top-box.height-gap
  tooltip.style.left=`${Math.max(margin,Math.min(rect.right-box.width,width-box.width-margin))}px`
  tooltip.style.top=`${Math.max(margin,Math.min(below+box.height<=height-margin?below:above,height-box.height-margin))}px`
 }
 // The short grace period lets the pointer cross the gap and read the tooltip.
 const closeAfterLeave=()=>{clearTimeout(closeTimer);closeTimer=setTimeout(()=>{if(active&&!active.matches(':hover')&&!active.contains(doc.activeElement))hide()},120)}
 root.addEventListener('pointerover',event=>{const help=helpFor(event.target);if(help&&!help.contains(event.relatedTarget))show(help)})
 root.addEventListener('pointerout',event=>{const help=helpFor(event.target);if(help&&!help.contains(event.relatedTarget))closeAfterLeave()})
 root.addEventListener('focusin',event=>{const help=helpFor(event.target);if(help)show(help)})
 root.addEventListener('focusout',event=>{const help=helpFor(event.target);if(help&&!help.contains(event.relatedTarget))closeAfterLeave()})
 root.addEventListener('click',event=>{if(active&&!active.contains(event.target))hide()})
 root.addEventListener('keydown',event=>{if(event.key==='Escape')hide()})
 root.addEventListener('scroll',event=>{if(active&&!active.querySelector('[role="tooltip"]').contains(event.target))hide()},true)
 view.addEventListener('resize',hide)
}
