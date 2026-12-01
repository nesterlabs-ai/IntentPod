import {createHash} from 'node:crypto'
import {setTimeout as pause} from 'node:timers/promises'
import {DeliveryError, type SourceDocument} from '@nester/delivery'
import {boundedJson, type SourceConnection, type SourceConnector} from './sources.js'

export const NOTION_VERSION = '2026-03-11'
const uuid = (value: string) => /^[a-f0-9]{32}$/i.test(value.replaceAll('-', ''))
const normalized = (value: string) => value.replaceAll('-', '').toLowerCase()
const invalid = () => new DeliveryError('invalid_notion_source', 'Select up to 20 Notion page IDs and 10 data source IDs, and provide a read-content integration token.', 400)

/** Reads only explicitly selected pages and data-source rows, never workspace search. */
export function notionSource(config: SourceConnection, fetchClient: typeof fetch, now: () => number): SourceConnector {
  const pages = config.pageIds ?? [], databases = config.dataSourceIds ?? []
  if (!config.token?.trim() || /[\r\n\0]/.test(config.token) || !Array.isArray(pages) || !Array.isArray(databases) || pages.length > 20 || databases.length > 10 || !pages.length && !databases.length || [...pages,...databases].some(id => typeof id !== 'string' || !uuid(id))) throw invalid()
  let lastRequest = 0
  const get = async (path: string, body?: unknown) => {
    // Notion permits an average of three requests/second. Jobs retry rate limits durably.
    await pause(Math.max(0, 350 - (Date.now() - lastRequest))); lastRequest = Date.now()
    return boundedJson(await fetchClient(`https://api.notion.com/v1${path}`, {method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:`Bearer ${config.token}`,'Notion-Version':NOTION_VERSION,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}))
  }
  return {id:config.id,kind:'notion',projectId:config.projectId,actorId:config.actorId,pollIntervalSeconds:config.pollIntervalSeconds,completeSnapshot:true,poll:async()=>{
    const ids = new Map(pages.map(id => [normalized(id), id]))
    for (const database of databases) {
      let cursor: string | undefined; const seen = new Set<string>()
      for (let page = 0;; page++) {
        if (page >= 20) throw new DeliveryError('source_scan_incomplete','Narrow the selected Notion data sources.',413)
        const result = await get(`/data_sources/${database}/query`, {page_size:100,...(cursor?{start_cursor:cursor}:{})})
        if (!Array.isArray(result.results) || typeof result.has_more !== 'boolean') throw new DeliveryError('invalid_source_response','Notion returned an incomplete page collection.',502)
        for (const row of result.results) {
          if (row.object !== 'page' || !uuid(row.id) || row.parent?.type !== 'data_source_id' || normalized(row.parent.data_source_id ?? '') !== normalized(database)) throw new DeliveryError('source_scope_mismatch','Notion returned a page outside the selected data source.',403)
          if (!row.archived && !row.in_trash) ids.set(normalized(row.id),row.id)
        }
        if (ids.size > 200) throw new DeliveryError('source_scan_incomplete','Select fewer than 200 Notion pages per import.',413)
        if (!result.has_more) break
        if (typeof result.next_cursor !== 'string' || !result.next_cursor || seen.has(result.next_cursor)) throw new DeliveryError('source_scan_incomplete','Notion pagination did not advance.',502)
        const next: string = result.next_cursor; cursor = next; seen.add(next)
      }
    }
    const sources: SourceDocument[] = []; let bytes = 0
    for (const [id, selected] of ids) {
      const page = await get(`/pages/${selected}`)
      if (!uuid(page.id) || normalized(page.id) !== id) throw new DeliveryError('source_scope_mismatch','Notion page identity did not match the selection.',403)
      if (page.archived || page.in_trash) continue
      const body = await get(`/pages/${selected}/markdown`)
      const verified = await get(`/pages/${selected}`)
      if(verified.id!==page.id||verified.last_edited_time!==page.last_edited_time||verified.archived||verified.in_trash)throw new DeliveryError('source_scan_incomplete','Notion changed while its content was being read. Retry the import.',409)
      if (body.truncated || body.unknown_block_ids?.length || typeof body.markdown !== 'string') throw new DeliveryError('source_scan_incomplete','Notion could not return the complete selected page. Resolve unsupported blocks or narrow the page.',502)
      const title = Object.values(page.properties ?? {}).filter((property: any) => property.type === 'title').flatMap((property: any) => property.title ?? []).map((part: any) => part.plain_text ?? part.text?.content ?? '').join('').trim() || 'Notion page'
      // Property text is retained alongside the body; signed file URLs and binary bodies are excluded.
      const properties = Object.entries(page.properties ?? {}).flatMap(([name, property]: [string, any]) => {
        const value = property[property.type]
        if (['title','files'].includes(property.type) || value == null) return []
        const text = property.type === 'rich_text' ? value.map((part:any)=>part.plain_text??part.text?.content??'').join('') : ['number','checkbox','url','email','phone_number'].includes(property.type) ? String(value) : ['select','status'].includes(property.type) ? value.name : property.type === 'multi_select' ? value.map((item:any)=>item.name).join(', ') : property.type === 'date' ? [value.start,value.end].filter(Boolean).join(' – ') : undefined
        return text ? [`${name}: ${text}`] : []
      })
      const text = [`# ${title}`,...properties,body.markdown].join('\n\n')
      bytes += Buffer.byteLength(text)
      if (text.length > 120000 || bytes > 4*1024*1024) throw new DeliveryError('source_scan_incomplete','Split large Notion collections into smaller imports.',413)
      const occurredAt = page.last_edited_time
      if (typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) throw new DeliveryError('invalid_source_response','Notion page revision time is missing.',502)
      const revision = createHash('sha256').update(JSON.stringify([text,occurredAt])).digest('hex')
      sources.push({id:`${config.id}:notion:${id}`,projectId:config.projectId,kind:'document',title:title.slice(0,500),text,owner:config.actorId,occurredAt,capturedAt:new Date(now()).toISOString(),revision,audience:config.audience,retainUntil:new Date(now()+config.retentionDays*86400000).toISOString(),url:`https://www.notion.so/${id}`})
    }
    return sources
  }}
}
