import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

interface Entry { id: string; payload: unknown; hash: string; state: 'pending' | 'delivered'; attempts: number; nextAt: number }

/** Single-owner outbox for an existing service handing events to a durable receiver. */
export class DurableHttpOutbox {
  private mutation = Promise.resolve()
  private flushing?: Promise<{ pending: number; delivered: number }>
  constructor(private readonly path: string, private readonly send: (payload: unknown) => Promise<void>, private readonly now = Date.now) {}
  private async read(): Promise<Record<string, Entry>> {
    try {
      const value: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((item) => !item || !['pending','delivered'].includes(item.state) || typeof item.hash !== 'string')) throw new Error('invalid_http_outbox')
      return Object.assign(Object.create(null), value) as Record<string, Entry>
    } catch(error) { if (error && typeof error==='object' && 'code' in error && error.code==='ENOENT') return Object.create(null); throw error }
  }
  private async change<T>(operation: (entries: Record<string, Entry>) => T): Promise<T> {
    const run = this.mutation.then(async () => {
      const entries = await this.read(), result = operation(entries)
      await mkdir(dirname(this.path), {recursive:true})
      const temporary = `${this.path}.${randomUUID()}.tmp`, file = await open(temporary,'wx',0o600)
      try { await file.writeFile(JSON.stringify(entries)); await file.sync(); await file.close(); await rename(temporary,this.path) }
      finally { await file.close().catch(()=>undefined); await unlink(temporary).catch(()=>undefined) }
      return result
    })
    this.mutation = run.then(()=>undefined,()=>undefined); return run
  }
  async enqueue(id: string, payload: unknown): Promise<void> {
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    await this.change((entries)=>{
      if (entries[id]) { if (entries[id]!.hash !== hash) throw new Error('outbox_identity_conflict'); return }
      entries[id] = {id,payload,hash,state:'pending',attempts:0,nextAt:this.now()}
    })
  }
  async flush(): Promise<{pending:number;delivered:number}> {
    if (this.flushing) return this.flushing
    this.flushing = this.deliver().finally(()=>{this.flushing=undefined}); return this.flushing
  }
  private async deliver(): Promise<{pending:number;delivered:number}> {
    let delivered=0
    await this.mutation
    for (const entry of Object.values(await this.read())) {
      if (entry.state!=='pending' || entry.nextAt>this.now()) continue
      try {
        await this.send(entry.payload)
        await this.change(entries=>{entries[entry.id]!.state='delivered';entries[entry.id]!.payload=null}); delivered++
      } catch {
        await this.change(entries=>{const current=entries[entry.id]!;current.attempts++;current.nextAt=this.now()+Math.min(300_000,1000*2**Math.min(current.attempts,8))})
      }
    }
    return {pending:Object.values(await this.read()).filter(entry=>entry.state==='pending').length,delivered}
  }
}
