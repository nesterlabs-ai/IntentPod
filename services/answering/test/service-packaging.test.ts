import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const root = new URL('../../../', import.meta.url)
describe('service build inputs', () => {
  it('includes workspace dependencies in every service TypeScript graph', async () => {
    for (const service of ['meeting-ingest', 'slack-connector', 'answering', 'coordinator']) {
      const pkg = JSON.parse(await readFile(new URL(`services/${service}/package.json`, root), 'utf8'))
      const config = JSON.parse(await readFile(new URL(`services/${service}/tsconfig.json`, root), 'utf8'))
      const dependencies = Object.keys(pkg.dependencies ?? {}).filter(name => name.startsWith('@nester/')).map(name => `../../packages/${name.slice('@nester/'.length)}`)
      expect(config.references?.map(({ path }: {path:string}) => path), `${service} project references`).toEqual(expect.arrayContaining(dependencies))
    }
  })
  it('copies referenced service inputs into each production image build', async () => {
    for (const service of ['meeting-ingest', 'slack-connector', 'answering', 'coordinator']) {
      const dockerfile = await readFile(new URL(`services/${service}/Dockerfile`, root), 'utf8')
      const config = JSON.parse(await readFile(new URL(`services/${service}/tsconfig.json`, root), 'utf8'))
      for (const {path} of config.references ?? []) {
        const referenced = /^\.\.\/([^/]+)$/.exec(path)?.[1]
        if (referenced) expect(dockerfile).toContain(`COPY services/${referenced} ./services/${referenced}`)
      }
    }
  })
})
