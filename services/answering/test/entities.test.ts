import { describe, expect, it } from 'vitest'

import { EntityRegistry, personEntity, type Entity } from '../src/entities.js'

const jordan = personEntity('Jordan Rivera', ['retl'], ['Jordan', 'jrivera@retail.example'])
const client: Entity = {
  id: 'client:exampleretail', kind: 'client', name: 'ExampleRetail', space: 'clients',
  aliases: ['ExmpleRetail', 'ExampleRtail'], projectIds: ['retl']
}

const registry = (): EntityRegistry => {
  const r = new EntityRegistry()
  r.register(jordan)
  r.register(client)
  return r
}

describe('EntityRegistry', () => {
  it('resolves a canonical name and a registered alias', () => {
    expect(registry().resolve('Jordan Rivera')).toMatchObject({ via: 'exact' })
    expect(registry().resolve('jrivera@retail.example')).toMatchObject({ via: 'alias' })
    expect(registry().resolve('  jordan  ')?.entity.id).toBe('person:jordan-rivera')
  })

  it('resolves nothing for an unknown mention rather than guessing', () => {
    // Fuzzy matching here is how an observation ends up on the wrong subject.
    expect(registry().resolve('Jordan L')).toBeUndefined()
    expect(registry().resolve('that guy from ExampleRetail')).toBeUndefined()
  })

  it('resolves nothing when a name is ambiguous', () => {
    const r = registry()
    r.register(personEntity('Jordan Lee', ['other'], ['Jordan']))

    expect(r.resolve('Jordan')).toBeUndefined()
    expect(r.resolve('Jordan Rivera')?.entity.id).toBe('person:jordan-rivera')
  })

  it('narrows an ambiguous mention by kind', () => {
    const r = registry()
    r.register({ ...client, id: 'project:exampleretail', kind: 'project', aliases: ['ExampleRetail'] })

    expect(r.resolve('ExampleRetail')).toBeUndefined()
    expect(r.resolve('ExampleRetail', { kind: 'client' })?.entity.id).toBe('client:exampleretail')
  })

  it('keeps one entity across projects instead of copying it', () => {
    const r = registry()
    r.register(personEntity('Jordan Rivera', ['retl-phase-2'], ['KL']))

    expect(r.projectsSharing('person:jordan-rivera')).toEqual(['retl', 'retl-phase-2'])
    expect(r.get('person:jordan-rivera')!.aliases).toContain('KL')
    expect(r.forProject('retl-phase-2').map(({ id }) => id)).toEqual(['person:jordan-rivera'])
  })

  it('files entities in domains that outlive the project', () => {
    expect(registry().inSpace('people').map(({ id }) => id)).toEqual(['person:jordan-rivera'])
    expect(registry().inSpace('clients').map(({ id }) => id)).toEqual(['client:exampleretail'])
  })

  it('does not rename or move an entity on re-registration', () => {
    const r = registry()
    r.register({ ...jordan, name: 'Someone Else', space: 'internal' })

    expect(r.get('person:jordan-rivera')).toMatchObject({ name: 'Jordan Rivera', space: 'people' })
  })
})
