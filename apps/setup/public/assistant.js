export const DEFAULT_ASSISTANT_NAME='NesterAI'
export function assistantName(model){return model.fields?.NESTERAI_ASSISTANT_NAME?.trim()||DEFAULT_ASSISTANT_NAME}
// Use only with static interface copy, before escaping it for its HTML context.
export function assistantText(model,text){return text.split(DEFAULT_ASSISTANT_NAME).join(assistantName(model))}
// Replace names only in static copy, never interpolated project names, URLs or data.
export function assistantHtml(model){
 const name=assistantName(model).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
 return (parts,...values)=>parts.map((part,index)=>part.split(DEFAULT_ASSISTANT_NAME).join(name)+(index<values.length?values[index]:'')).join('')
}
export function renderAssistantSettings(model,field){
 return `<section class="card assistant-settings"><h2 class="card-title">Your assistant</h2><p class="card-subtitle">Choose what your coordinating assistant calls itself. You can change this any time.</p><div class="assistant-name-controls">${field('NESTERAI_ASSISTANT_NAME','Assistant name',{value:DEFAULT_ASSISTANT_NAME,placeholder:DEFAULT_ASSISTANT_NAME,hint:'Up to 60 characters. Leave blank to use NesterAI.'})}<button class="button secondary" data-action="save-assistant-name">Save name</button></div><p class="field-hint">Saved names apply to new Telegram replies. The bot’s profile name and @username are managed separately in BotFather.</p></section>`
}
