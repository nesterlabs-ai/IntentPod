import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createConfigStore } from '../lib/config.mjs'
import { composeArguments } from '../lib/deploy.mjs'
import { probeIntegration } from '../lib/integrations.mjs'
import { createSetupState, dashboardNav, renderSetupHtml, withModelDefaults } from '../public/app.js'

for (const capabilities of ['meetings', 'knowledge', 'meetings,knowledge', 'meetings,knowledge,development']) {
  test(`setup persists and probes only selected capabilities: ${capabilities}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pod-capabilities-'))
    try {
      const store = createConfigStore({ directory, sourceRoot: resolve('.') })
      await store.initialize()
      await store.update({ fields: { NESTERAI_CAPABILITIES: capabilities, COORDINATOR_LLM_MODEL: 'test-model', COORDINATOR_LLM_PROVIDER: 'openai', COORDINATOR_LLM_BASE_URL: 'https://api.openai.com/v1' }, secrets: { COORDINATOR_PROVIDER_API_KEY: 'fixture-model-key' } })
      const { env } = await store.load(), development = capabilities.includes('development')
      assert.equal(composeArguments('.', directory, env, 'core').includes('development'), development)
      const result = await probeIntegration('models', env, { fetchClient: async () => Response.json({ data: [{ id: 'test-model' }] }) })
      assert.equal(result.status, development ? 'incomplete' : 'connected')
      assert.deepEqual(result.details.agents.map(agent => agent.agent).sort(), development ? ['nesterai', 'sarah'] : ['nesterai'])
      const model = { ...createSetupState(), fields: { NESTERAI_CAPABILITIES: capabilities }, step: 1 }
      const html = renderSetupHtml(model)
      assert.equal(html.includes('id="sarah-model-heading"'), development)
      assert.equal(dashboardNav(model).some(([id]) => id === 'projects'), development)
      if(!development)assert.match(renderSetupHtml({...model,step:3,ui:{...model.ui,page:'projects'}}),/Development is disabled/)
      assert.equal(dashboardNav(model).some(([id]) => id === 'meetings'), capabilities.includes('meetings'))
      const defaults = withModelDefaults(model)
      if (!development) assert.equal(defaults.fields.SARAH_AUTH_MODE, undefined)
      await store.update({ fields: { NESTERAI_CAPABILITIES: `${capabilities.includes('development') ? 'knowledge' : 'knowledge,development'}` } })
      assert.equal((await store.load()).env.COORDINATOR_PROVIDER_API_KEY, 'fixture-model-key')
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
}
test('invalid or empty selections fail and capability changes invalidate saved model verification', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pod-capabilities-'))
  try {
    const store = createConfigStore({ directory, sourceRoot: resolve('.') }); await store.initialize()
    for (const value of ['', 'platform', 'knowledge,unknown']) await assert.rejects(store.update({ fields: { NESTERAI_CAPABILITIES: value } }), { code: 'invalid_capabilities' })
    await store.update({ fields: { NESTERAI_CAPABILITIES: 'knowledge' } })
    await store.saveSetupPatch({ checks: { models: { status: 'connected' } } })
    assert.equal((await store.publicState()).checks.models.status, 'connected')
    await store.update({ fields: { NESTERAI_CAPABILITIES: 'knowledge,development' } })
    assert.equal((await store.publicState()).checks.models, undefined)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
