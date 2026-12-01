const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
const date=value=>value?new Date(value).toLocaleString():'No successful import yet'
const statuses={pending:'Waiting to sync',syncing:'Importing',ready:'Last import complete',failed:'Import needs attention',paused:'Paused'}
/** Connected import freshness. */
export function renderSourceImports(model) {
  const imports=model.sourceImports??[]
  return `${imports.length?`<details class="advanced"><summary>Connected source freshness</summary>${imports.map(row=>`<p><strong>${h(row.name)}</strong> · ${h(statuses[row.status]??'Status unavailable')}${row.stale?' · freshness needs checking':''}<br>Last successful import: ${h(date(row.lastCompletedAt))}<br>${h(row.retained)} current sources · ${h(row.compiled)} compiled · ${h(row.compiling)} awaiting compilation · ${h(row.compilationFailed)} compilation failures${row.errorCode?'<br>Ask the operator to review this import in Integrations.':''}</p>`).join('')}<p>Connection access does not prove that every document was imported or compiled. Refresh to load the latest status.</p></details>`:''}`
}
/** The original text around a cited passage. */
export function renderSourceContext(model) {
  const context=model.sourceContext
  return `${context?`<section class="source-context" aria-label="Original source context" tabindex="-1"><h3>${h(context.title)}</h3><p>Original retained source · characters ${h(context.offset)}–${h(context.end)} of ${h(context.totalChars)} · ${h(context.occurredAt)}</p><small>Source revision: ${h(context.version)}</small><pre>${h(context.text)}</pre><div class="connection-actions">${context.previousOffset!==undefined?`<button class="button secondary small" data-source-key="${h(context.sourceKey)}" data-source-offset="${context.previousOffset}" data-source-version="${h(context.version)}">Previous context</button>`:''}${context.nextOffset!==undefined?`<button class="button secondary small" data-source-key="${h(context.sourceKey)}" data-source-offset="${context.nextOffset}" data-source-version="${h(context.version)}">Continue reading</button>`:''}${context.url?`<a class="button secondary small" href="${h(context.url)}" target="_blank" rel="noopener noreferrer">Open original</a>`:''}<button class="button secondary small" data-source-close>Close source</button></div></section>`:''}`
}
export function renderKnowledgeSources(model) {
  const sources=model.sources??[]
  return `${renderSourceImports(model)}${sources.length?`<details class="advanced"><summary>Retained sources · ${sources.length}</summary><p>Expand a source to inspect its surrounding text. Access, retention and revision are checked on every request.</p>${sources.map(source=>`<p><button class="button secondary small" data-source-key="${h(source.sourceKey)}">${h(source.title)}</button> · ${h(source.origin?.provider??source.kind)} · captured ${h(date(source.capturedAt))}</p>`).join('')}</details>`:''}${renderSourceContext(model)}`
}
