import { createServer } from 'node:net'

async function available(port, host) {
  const server = createServer()
  return new Promise((resolve, reject) => {
    server.once('error', error => {
      if (['EADDRINUSE', 'EACCES'].includes(error.code)) resolve(false)
      else reject(error)
    })
    server.listen({port, host, exclusive:true}, () => server.close(error => error ? reject(error) : resolve(true)))
  })
}

export async function chooseInstallationPorts({preferred={coordinator:3500,meetings:3000,slack:3100,members:3510},host='127.0.0.1'}={}) {
  const selected = new Set(), result = {}
  for (const [service, key] of [['coordinator','COORDINATOR_PORT'],['meetings','MEETING_INGEST_PORT'],['slack','SLACK_CONNECTOR_PORT'],['members','MEMBER_PORTAL_PORT']]) {
    const first = preferred[service] ?? (service === 'members' ? 3510 : undefined)
    if (!Number.isInteger(first) || first < 1024 || first > 65435) throw new Error('Installation ports must be from 1024 to 65435')
    let chosen
    for (let offset=0;offset<100;offset++) {
      const port=first+offset
      if (!selected.has(port) && await available(port,host)) {chosen=port;break}
    }
    if (!chosen) throw new Error(`No available local port for ${service}. Close unused local services and retry setup.`)
    selected.add(chosen);result[key]=String(chosen)
  }
  return result
}
