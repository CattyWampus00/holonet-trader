import { describe, expect, it } from 'vitest'
import { Store } from '../src/main/db'
import type { ParsedMail } from '../src/shared/types'

const sale = (id: string, ts: number, item: string, qty: number, price: number): ParsedMail => ({
  mailId: id, timestamp: ts, kind: 'sale', vendor: 'Shop', itemName: item, quantity: qty, price, counterparty: 'Bob'
})
const future = () => Math.floor(Date.now() / 1000) + 3600

describe('Store', () => {
  it('ignores duplicate mails', () => {
    const s = new Store(':memory:')
    expect(s.insertEvent('A', sale('1', 10, 'Thing', 1, 100)).inserted).toBe(true)
    expect(s.insertEvent('A', sale('1', 10, 'Thing', 1, 100)).inserted).toBe(false)
    expect(s.insertEvent('B', sale('1', 10, 'Thing', 1, 100)).inserted).toBe(true) // same id, other character
  })

  it('reduces stock only for sales after the item was added', () => {
    const s = new Store(':memory:')
    s.insertEvent('A', sale('1', 10, 'Crate Thing', 25, 2500)) // old sale, before the item exists
    const id = s.saveItem({ name: 'crate thing', onHand: 100, costEach: 50, lowThreshold: null, notes: '' })
    expect(s.getItem(id)!.onHand).toBe(100) // history did not touch the manual count
    s.insertEvent('A', sale('2', future(), 'Crate Thing', 25, 2500)) // new sale
    expect(s.getItem(id)!.onHand).toBe(75)
    s.insertEvent('A', sale('2', future(), 'Crate Thing', 25, 2500)) // duplicate
    expect(s.getItem(id)!.onHand).toBe(75)
  })

  it('never goes below zero and remembers aliases', () => {
    const s = new Store(':memory:')
    const id = s.saveItem({ name: 'Armor Attachment', onHand: 1, costEach: 0, lowThreshold: 2, notes: '' })
    s.insertEvent('A', sale('1', future(), 'Constitution Armor Attachment', 1, 700000))
    expect(s.unmatched()).toHaveLength(1)
    s.linkAlias('constitution armor attachment', id)
    expect(s.getItem(id)!.onHand).toBe(0)
    expect(s.unmatched()).toHaveLength(0)
    s.insertEvent('A', sale('2', future(), 'Constitution Armor Attachment', 3, 1))
    expect(s.getItem(id)!.onHand).toBe(0)
  })

  it('undoes a wrong link: stock comes back and the sales are unmatched again', () => {
    const s = new Store(':memory:')
    const id = s.saveItem({ name: 'Rifle Scope', onHand: 10, costEach: 0, lowThreshold: null, notes: '' })
    const other = s.saveItem({ name: 'Pistol Grip', onHand: 5, costEach: 0, lowThreshold: null, notes: '' })
    s.insertEvent('A', sale('1', future(), 'Pistol Barrel', 2, 100))
    s.linkAlias('pistol barrel', id) // the mis-click
    s.insertEvent('A', sale('2', future(), 'Pistol Barrel', 3, 100)) // later sale follows the wrong link
    expect(s.getItem(id)!.onHand).toBe(5)
    const link = { key: 'pistol barrel', name: 'Pistol Barrel', sales: 2, itemId: id, itemName: 'Rifle Scope' }
    expect(s.linkedNames(id)).toEqual([link])
    expect(s.linkedNames(other)).toEqual([])
    expect(s.linkedNames()).toEqual([link]) // every link, for the overview list

    expect(s.unlinkAlias('pistol barrel')).toBe(5)
    expect(s.getItem(id)!.onHand).toBe(10)
    expect(s.linkedNames(id)).toEqual([])
    expect(s.unmatched()).toMatchObject([{ key: 'pistol barrel', sales: 2, units: 5 }])
    expect(s.unlinkAlias('pistol barrel')).toBe(0) // second undo does nothing

    s.linkAlias('pistol barrel', other) // the right link works afterwards
    expect(s.getItem(other)!.onHand).toBe(0)
    expect(s.getItem(id)!.onHand).toBe(10)
  })

  it('archives a retired item: sales stay matched, restock brings it back', () => {
    const s = new Store(':memory:')
    const id = s.saveItem({ name: 'Ore (Fakeium)', onHand: 3, costEach: 10, lowThreshold: null, notes: '' })
    s.insertEvent('A', sale('1', future(), 'Ore (Fakeium)', 3, 30))
    expect(s.getItem(id)).toMatchObject({ onHand: 0, archived: false })

    s.setArchived(id, true)
    expect(s.getItem(id)!.archived).toBe(true)
    expect(s.unmatched()).toEqual([]) // its sales did not fall back to unmatched
    s.setArchived(id, true) // archiving twice is harmless
    expect(s.getItem(id)!.archived).toBe(true)

    s.adjustStock(id, -1, 'correction') // a removal keeps it archived
    expect(s.getItem(id)!.archived).toBe(true)
    s.adjustStock(id, 50, 'bought from another player')
    expect(s.getItem(id)).toMatchObject({ onHand: 50, archived: false })

    s.setArchived(id, true)
    s.saveItem({ id, name: 'Ore (Fakeium)', onHand: 0, costEach: 12, lowThreshold: null, notes: '' }) // edit without stock
    expect(s.getItem(id)!.archived).toBe(true)
    s.saveItem({ id, name: 'Ore (Fakeium)', onHand: 5, costEach: 12, lowThreshold: null, notes: '' }) // edit adds stock
    expect(s.getItem(id)!.archived).toBe(false)
    s.setArchived(id, true)
    s.setArchived(id, false) // Restore button
    expect(s.getItem(id)!.archived).toBe(false)
  })

  it('ignores and un-ignores unmatched sale names', () => {
    const s = new Store(':memory:')
    s.insertEvent('A', sale('1', 10, 'Odd Thing', 1, 5))
    s.insertEvent('A', sale('2', 11, 'Odd Thing', 2, 5))
    s.insertEvent('A', sale('3', 12, 'Other Thing', 1, 5))
    s.ignoreName('odd thing')
    expect(s.unmatched().map((u) => u.key)).toEqual(['other thing'])
    expect(s.ignoredNames()).toEqual([{ key: 'odd thing', name: 'Odd Thing', sales: 2 }])
    s.ignoreName('odd thing') // twice is harmless
    s.unignoreName('odd thing')
    expect(s.unmatched().map((u) => u.key).sort()).toEqual(['odd thing', 'other thing'])
    expect(s.ignoredNames()).toEqual([])
  })

  it('summarises revenue', () => {
    const s = new Store(':memory:')
    s.insertEvent('A', sale('1', 1000, 'X', 2, 500))
    s.insertEvent('A', sale('2', 2000, 'Y', 1, 700))
    expect(s.summary(0, 5000).totals).toMatchObject({ sales: 2, revenue: 1200, units: 3 })
  })
})

describe('Store character filter', () => {
  const mk = () => {
    const s = new Store(':memory:')
    s.insertEvent('Alpha', sale('1', 1000, 'X', 1, 100))
    s.insertEvent('Alpha', sale('2', 1100, 'Y', 1, 200))
    s.insertEvent('Beta', sale('1', 1200, 'Z', 1, 400))
    return s
  }
  it('limits the summary to one character', () => {
    const s = mk()
    expect(s.summary(0, 5000).totals).toMatchObject({ sales: 3, revenue: 700 })
    expect(s.summary(0, 5000, 'Alpha').totals).toMatchObject({ sales: 2, revenue: 300 })
    expect(s.summary(0, 5000, 'Beta').byDay).toHaveLength(1)
    expect(s.summary(0, 5000, 'Nobody').totals).toMatchObject({ sales: 0, revenue: 0 })
  })
  it('keeps the by-character comparison complete even when filtered', () => {
    expect(mk().summary(0, 5000, 'Alpha').byCharacter).toHaveLength(2)
  })
  it('limits the sales list to one character', () => {
    const rows = mk().listEvents({ character: 'Beta' })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.character).toBe('Beta')
  })
})

describe('Store structures', () => {
  const elite = { name: 'My Elite Ore Harvester', kind: 'harvester' as const, lots: 3, maintPerHour: 84, powerPerHour: 165, storage: 431046, efficiency: null }
  const fromType = (typeId: number, over: Partial<Parameters<Store['saveStructure']>[0]> = {}) => ({
    character: 'Testa', typeId, name: 'Ore field 1', kind: 'harvester' as const, planet: 'Talus', notes: '',
    lots: 3, maintPerHour: 84, powerPerHour: 165, storage: 431046, efficiency: null, ...over
  })

  it('saves machine types and structures that keep their own copy of the stats', () => {
    const s = new Store(':memory:')
    const t = s.saveMachineType(elite)
    expect(s.listMachineTypes()).toEqual([{ id: t, ...elite }])
    const id = s.saveStructure(fromType(t, { storage: 430831 })) // this deed's storage differs a little
    s.saveMachineType({ id: t, ...elite, maintPerHour: 90 }) // editing the type later...
    const [st] = s.listStructures()
    expect(st).toMatchObject({ id, typeName: 'My Elite Ore Harvester', maintPerHour: 84, storage: 430831, state: 'running', lastReading: null })
    s.deleteMachineType(t) // ...or deleting it does not touch the structure's numbers
    expect(s.listStructures()[0]).toMatchObject({ typeId: null, typeName: null, maintPerHour: 84 })
  })

  it('keeps a state history and only records real changes', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    s.setStructureState(id, 'idle', 2_000_000_000)
    s.setStructureState(id, 'idle', 2_000_000_100) // same state: ignored
    s.setStructureState(id, 'packed', 2_000_000_200)
    expect(s.structureStates(id).map((x) => x.state)).toEqual(['running', 'idle', 'packed'])
    expect(s.listStructures()[0]).toMatchObject({ state: 'packed', stateSince: 2_000_000_200 })
  })

  it('packing up ends the resource and clears the planet, keeping the history', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Iron', concentration: 80 }, 2_000_000_000)
    s.setStructureState(id, 'idle', 2_000_000_100) // idle keeps both
    expect(s.listStructures()[0]).toMatchObject({ planet: 'Talus', resource: { name: 'Fakeorite' } })
    s.setStructureState(id, 'packed', 2_000_000_200)
    expect(s.listStructures()[0]).toMatchObject({ planet: '', resource: null })
    expect(s.resourceHistory(id).map((r) => [r.name, r.toTs])).toEqual([['Fakeorite', 2_000_000_200]])
    s.setStructureState(id, 'running', 2_000_000_300) // placed again: nothing comes back by itself
    expect(s.listStructures()[0]).toMatchObject({ planet: '', resource: null })
  })

  it('clears structures that were packed up before the change, once', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Iron', concentration: 80 }, 2_000_000_000)
    // the old behavior: packed up, planet and resource left in place
    const db = (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db
    db.prepare('INSERT INTO structure_states(structure_id,state,ts) VALUES(?,?,?)').run(id, 'packed', 2_000_000_500)
    db.prepare("DELETE FROM settings WHERE key='packedCleared'").run()
    ;(s as unknown as { clearOldPackedUp(): void }).clearOldPackedUp()
    expect(s.listStructures()[0]).toMatchObject({ planet: '', resource: null })
    expect(s.resourceHistory(id)[0]!.toTs).toBe(2_000_000_500)
  })

  it('puts structures in sets by name and drops a set once it is empty', () => {
    const s = new Store(':memory:')
    const t = s.saveMachineType(elite)
    const a = s.saveStructure(fromType(t, { name: 'Ore 1', setName: 'Mineral set' }))
    const b = s.saveStructure(fromType(t, { name: 'Ore 2', setName: 'mineral SET ' })) // same set, any case
    const c = s.saveStructure(fromType(t, { name: 'Ore 3' })) // no setName: no set
    const byId = () => new Map(s.listStructures().map((x) => [x.id, x]))
    expect(byId().get(a)!.setId).toBe(byId().get(b)!.setId)
    expect(byId().get(a)!.setName).toBe('Mineral set')
    expect(byId().get(c)).toMatchObject({ setId: null, setName: null })

    const setId = byId().get(a)!.setId!
    expect(() => s.renameSet(setId, '')).toThrow()
    s.saveStructure(fromType(t, { name: 'Ore 3', id: c, setName: 'Other set' }))
    expect(() => s.renameSet(setId, 'other SET')).toThrow(/already/)
    s.renameSet(setId, 'Ore field')
    expect(byId().get(b)!.setName).toBe('Ore field')

    // Editing without a setName leaves the set alone; an empty one takes it out.
    s.saveStructure({ ...fromType(t, { name: 'Ore 1' }), id: a })
    expect(byId().get(a)!.setName).toBe('Ore field')
    s.saveStructure(fromType(t, { name: 'Ore 1', id: a, setName: '' }))
    s.deleteStructure(b)
    expect(byId().get(a)!.setId).toBeNull()
    const db = (s as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db
    expect(db.prepare('SELECT name FROM structure_sets').all()).toEqual([{ name: 'Other set' }])
  })

  it('New spawn places the ticked members of a set with one planet and resource; Pack up packs the set', () => {
    const s = new Store(':memory:')
    const t = s.saveMachineType(elite)
    const a = s.saveStructure(fromType(t, { name: 'Ore 1', setName: 'Ore set', planet: 'Yavin' }))
    const b = s.saveStructure(fromType(t, { name: 'Ore 2', setName: 'Ore set', character: 'Testb', state: 'packed', planet: '' }))
    const c = s.saveStructure(fromType(t, { name: 'Ore 3', setName: 'Ore set', state: 'packed', planet: '' }))
    const other = s.saveStructure(fromType(t, { name: 'Elsewhere' }))
    s.setHarvesterResource(a, { name: 'Oldium', type: 'Iron', concentration: 70 }, 2_000_000_000)
    const setId = s.listStructures().find((x) => x.id === a)!.setId!
    const get = (id: number) => s.listStructures().find((x) => x.id === id)!

    expect(() => s.newSpawn(setId, { planet: 'Lok', resource: null, ids: [a] })).toThrow(/resource/)
    const n = s.newSpawn(setId, { planet: ' Lok ', resource: { name: 'Fakeorite', type: 'Iron', concentration: 88 }, ids: [a, b, other] }, 2_000_000_100)
    expect(n).toBe(2) // "other" is not in the set
    expect(get(a)).toMatchObject({ state: 'running', planet: 'Lok', resource: { name: 'Fakeorite', concentration: 88 } })
    expect(get(b)).toMatchObject({ state: 'running', planet: 'Lok', resource: { name: 'Fakeorite' } })
    expect(get(c)).toMatchObject({ state: 'packed', planet: '', resource: null }) // unticked: stays a deed
    expect(get(other)).toMatchObject({ planet: 'Talus', resource: null })
    expect(s.resourceHistory(a).map((r) => [r.name, r.toTs])).toEqual([['Fakeorite', null], ['Oldium', 2_000_000_100]])

    expect(s.packUpSet(setId, {}, 2_000_000_200)).toBe(2)
    expect([get(a), get(b), get(c)].map((x) => [x.state, x.planet, x.resource])).toEqual([['packed', '', null], ['packed', '', null], ['packed', '', null]])
    expect(s.resourceHistory(b)[0]!.toTs).toBe(2_000_000_200)
    expect(get(other).state).toBe('running')
  })

  it('adds several at once; running harvesters start the resource; all or nothing', () => {
    const s = new Store(':memory:')
    const t = s.saveMachineType(elite)
    const ids = s.saveStructures([
      fromType(t, { name: 'Ore - XY1', setName: 'Ore set' }),
      fromType(t, { name: 'Ore - QX1', character: 'Testb', setName: 'Ore set' }),
      fromType(t, { name: 'Ore - QX2', character: 'Testb', state: 'packed', planet: '' })
    ], { name: 'Fakeorite', type: 'Iron', concentration: 75 })
    const got = s.listStructures().filter((x) => ids.includes(x.id)).map((x) => [x.name, x.state, x.setName, x.resource?.name ?? null])
    expect(got).toEqual([['Ore - XY1', 'running', 'Ore set', 'Fakeorite'], ['Ore - QX1', 'running', 'Ore set', 'Fakeorite'], ['Ore - QX2', 'packed', null, null]])
    // A row the database refuses (lots is NOT NULL) rolls back the whole batch.
    const before = s.listStructures().length
    expect(() => s.saveStructures([fromType(t, { name: 'Ore - XY2' }), { ...fromType(t, { name: 'Bad' }), lots: undefined as unknown as number }])).toThrow()
    expect(s.listStructures()).toHaveLength(before)
  })

  it('saves a round of readings at once, skipping empty ones', () => {
    const s = new Store(':memory:')
    const t = s.saveMachineType(elite)
    const [a, b, c] = s.saveStructures([fromType(t, { name: 'Ore - XY1' }), fromType(t, { name: 'Ore - XY2' }), fromType(t, { name: 'Ore - XY3' })])
    const none = { surplusMaint: null, surplusPower: null, extractionRate: null, hopperPct: null }
    const n = s.addReadings([
      { id: a!, reading: { ...none, surplusMaint: 5000, hopperPct: 40 } },
      { id: b!, reading: none },
      { id: c!, reading: { ...none, extractionRate: 12 } }
    ], 2_000_000_000)
    expect(n).toBe(2)
    const byId = new Map(s.listStructures().map((x) => [x.id, x]))
    expect(byId.get(a!)!.latest).toMatchObject({ maint: { value: 5000, ts: 2_000_000_000 }, hopper: { value: 40 } })
    expect(byId.get(b!)!.lastReading).toBeNull()
    expect(byId.get(c!)!.latest.rate).toEqual({ value: 12, ts: 2_000_000_000 })
  })

  it('keeps a resource history per harvester', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Crism Siliclastic Ore', concentration: 44 }, 2_000_000_000)
    s.setHarvesterResource(id, { name: 'fakeorite', type: 'Crism Siliclastic Ore', concentration: 45 }, 2_000_000_050) // same one: update only
    s.setHarvesterResource(id, { name: 'Testium', type: 'Iron', concentration: 70 }, 2_000_000_100)
    expect(s.resourceHistory(id).map((r) => [r.name, r.concentration, r.toTs])).toEqual([['Testium', 70, null], ['Fakeorite', 45, 2_000_000_100]])
    expect(s.listStructures()[0]!.resource).toMatchObject({ name: 'Testium', type: 'Iron' })
  })

  it('empty hopper only resets the hopper and timers; the total goes to inventory at pack up', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Crism Siliclastic Ore', concentration: 44 }, 2_000_000_000)
    s.addReading(id, { surplusMaint: 1000, surplusPower: 2000, extractionRate: 10, hopperPct: 80 }, 2_000_000_100)
    s.emptyHopper(id, { surplusMaint: 5000, surplusPower: null, extractionRate: 12 }, 2_000_000_200)
    expect(s.listItems()).toEqual([]) // nothing went to inventory
    expect(s.hopperLog(id)).toEqual([])
    expect(s.listStructures()[0]!.latest).toMatchObject({
      hopper: { value: 0, ts: 2_000_000_200 }, maint: { value: 5000 }, power: { value: 2000 }, rate: { value: 12 }
    })
    // Pack up with the spawn's total: it goes to inventory, then the resource ends.
    expect(s.packUp(id, 3000, 2_000_000_300)).toMatchObject({ itemName: 'Crism Siliclastic Ore (Fakeorite)', created: true })
    expect(s.listItems()[0]).toMatchObject({ onHand: 3000 })
    expect(s.listStructures()[0]).toMatchObject({ state: 'packed', resource: null })
    expect(s.hopperLog(id).map((h) => [h.resource, h.amount])).toEqual([['Fakeorite', 3000]])
    // No total given: it just packs up.
    s.setStructureState(id, 'running', 2_000_000_400)
    s.setHarvesterResource(id, { name: 'Testium', type: 'Iron', concentration: 60 }, 2_000_000_400)
    expect(s.packUp(id, null, 2_000_000_500)).toBeNull()
    expect(s.listItems()).toHaveLength(1)
  })

  it('pack up set takes a total per harvester', () => {
    const s = new Store(':memory:')
    const t = s.saveMachineType(elite)
    const a = s.saveStructure(fromType(t, { name: 'Ore 1', setName: 'Ore set' }))
    const b = s.saveStructure(fromType(t, { name: 'Ore 2', setName: 'Ore set' }))
    s.setHarvesterResource(a, { name: 'Fakeorite', type: 'Iron', concentration: 70 }, 2_000_000_000)
    s.setHarvesterResource(b, { name: 'Fakeorite', type: 'Iron', concentration: 70 }, 2_000_000_000)
    const setId = s.listStructures().find((x) => x.id === a)!.setId!
    expect(s.packUpSet(setId, { [a]: 700 }, 2_000_000_100)).toBe(2) // b gave no total
    expect(s.listItems()[0]).toMatchObject({ onHand: 700 })
    expect(s.listStructures().every((x) => x.state === 'packed')).toBe(true)
  })

  it('collects a harvest into inventory, matching resources by their own name', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    expect(() => s.collectHarvest(id, 100)).toThrow(/resource/) // no resource set yet

    // 1. No item and no sales yet: a new item named Type (Name).
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Crism Siliclastic Ore', concentration: 44 })
    const first = s.collectHarvest(id, 1000)
    expect(first).toMatchObject({ itemName: 'Crism Siliclastic Ore (Fakeorite)', created: true })
    expect(s.collectHarvest(id, 500)).toMatchObject({ itemId: first.itemId, created: false })
    expect(s.getItem(first.itemId)!.onHand).toBe(1500)

    // 2. Sold before under the vendor's broader name: the new item takes that name, so those sales match it.
    s.insertEvent('A', sale('1', 10, 'Ore (Testium)', 5000, 5000))
    s.setHarvesterResource(id, { name: 'Testium', type: 'Crism Siliclastic Ore', concentration: 60 })
    const second = s.collectHarvest(id, 2000)
    expect(second).toMatchObject({ itemName: 'Ore (Testium)', created: true })
    expect(s.unmatched()).toEqual([])

    // 3. An archived item for that resource comes back when harvested again.
    s.setArchived(first.itemId, true)
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Crism Siliclastic Ore', concentration: 44 })
    expect(s.collectHarvest(id, 10)).toMatchObject({ itemId: first.itemId, created: false })
    expect(s.getItem(first.itemId)).toMatchObject({ onHand: 1510, archived: false })
    expect(s.hopperLog(id).map((h) => [h.resource, h.amount])).toEqual([['Fakeorite', 10], ['Testium', 2000], ['Fakeorite', 500], ['Fakeorite', 1000]])
  })

  it('stores readings and returns the latest one', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure(fromType(s.saveMachineType(elite)))
    s.addReading(id, { surplusMaint: 63367, surplusPower: 110847, extractionRate: null, hopperPct: 0 }, 2_000_000_000)
    s.addReading(id, { surplusMaint: null, surplusPower: null, extractionRate: null, hopperPct: null }, 2_000_000_500) // empty: skipped
    s.addReading(id, { surplusMaint: 60000, surplusPower: null, extractionRate: 25, hopperPct: 12 }, 2_000_000_300)
    expect(s.listStructures()[0]!.lastReading).toEqual({ ts: 2_000_000_300, surplusMaint: 60000, surplusPower: null, extractionRate: 25, hopperPct: 12, items: null })
    // The countdowns use the newest value of each number, even when the newest reading left it empty.
    expect(s.listStructures()[0]!.latest).toEqual({
      maint: { value: 60000, ts: 2_000_000_300 }, power: { value: 110847, ts: 2_000_000_000 },
      rate: { value: 25, ts: 2_000_000_300 }, hopper: { value: 12, ts: 2_000_000_300 }, items: null
    })
    s.setHarvesterResource(id, { name: 'Fakeorite', type: 'Ore', concentration: null })
    s.emptyHopper(id, { surplusMaint: null, surplusPower: null, extractionRate: null }, 2_000_000_400) // emptying counts as a hopper reading of 0%
    expect(s.listStructures()[0]!.latest.hopper).toEqual({ value: 0, ts: 2_000_000_400 })
    // After a pack-up, the hopper and rate readings are from the last spawn; maintenance and power stay with the deed.
    s.setStructureState(id, 'packed', 2_000_000_600)
    s.setStructureState(id, 'running', 2_000_000_700)
    expect(s.listStructures()[0]!.latest).toMatchObject({ maint: { value: 60000 }, power: { value: 110847 }, rate: null, hopper: null })
    s.addReading(id, { surplusMaint: null, surplusPower: null, extractionRate: 30, hopperPct: 5 }, 2_000_000_800)
    expect(s.listStructures()[0]!.latest).toMatchObject({ rate: { value: 30 }, hopper: { value: 5 } })
    s.deleteStructure(id)
    expect(s.listStructures()).toEqual([])
  })
})

describe('Structure mails (Step 5)', () => {
  const base = { typeId: null, planet: 'Naboo', notes: '', storage: null, efficiency: null }
  const later = () => Math.floor(Date.now() / 1000) + 60
  const factory = (s: Store) => s.saveStructure({ ...base, character: 'Testchar', name: 'Test Weapon Factory', kind: 'factory', lots: 1, maintPerHour: 20, powerPerHour: 50, state: 'running' })

  it('sets a running factory to Idle when its "finished" mail arrives', () => {
    const s = new Store(':memory:')
    const id = factory(s)
    const ts = later()
    s.insertEvent('Testchar', { mailId: 'f1', timestamp: ts, kind: 'factory_done', structure: 'Test Weapon Factory' })
    const f = s.listStructures().find((x) => x.id === id)!
    expect(f.state).toBe('idle')
    expect(f.stateSince).toBe(ts)
    expect(s.structureMails()[0]).toMatchObject({ kind: 'factory_done', structureId: id })
  })

  it('records a 0 maintenance reading for an empty-pool mail', () => {
    const s = new Store(':memory:')
    const id = factory(s)
    s.insertEvent('Testchar', { mailId: 'm1', timestamp: later(), kind: 'structure_maint', structure: 'Test Weapon Factory', planet: 'naboo' })
    expect(s.listStructures().find((x) => x.id === id)!.latest.maint?.value).toBe(0)
  })

  it('changes nothing for mails older than the structure, or with no match', () => {
    const s = new Store(':memory:')
    const id = factory(s)
    s.insertEvent('Testchar', { mailId: 'old', timestamp: 1000, kind: 'factory_done', structure: 'Test Weapon Factory' })
    s.insertEvent('Testchar', { mailId: 'x', timestamp: later(), kind: 'factory_done', structure: 'Some Other Factory' })
    expect(s.listStructures().find((x) => x.id === id)!.state).toBe('running')
    expect(s.structureMails().map((m) => m.structureId)).toEqual([null]) // the 1000 one is older than 14 days
  })

  it('keeps construction mails with the lots left', () => {
    const s = new Store(':memory:')
    s.insertEvent('Testchar', { mailId: 'c1', timestamp: later(), kind: 'construction', structure: 'Elite Mineral Harvester', lotsLeft: 4 })
    expect(s.structureMails()).toMatchObject([{ kind: 'construction', name: 'Elite Mineral Harvester', lotsLeft: 4, structureId: null }])
  })
})

describe('Clearing structure notices (Step 6)', () => {
  const base = { typeId: null, planet: 'Talus', notes: '', storage: null, efficiency: null }
  const later = () => Math.floor(Date.now() / 1000) + 60
  const add = (s: Store, name: string) => s.saveStructure({ ...base, character: 'Testchar', name, kind: 'factory', lots: 1, maintPerHour: 20, powerPerHour: 50, state: 'running' })
  const maintMail = (id: string, name: string, ts: number): ParsedMail => ({ mailId: id, timestamp: ts, kind: 'structure_maint', structure: name, planet: 'talus' })

  it('dismisses a mail by hand', () => {
    const s = new Store(':memory:')
    s.insertEvent('Testchar', maintMail('m1', 'Equipment Factory', later()))
    const [m] = s.structureMails()
    expect(m!.dismissed).toBe(false)
    s.dismissMail(m!.id)
    expect(s.structureMails()[0]!.dismissed).toBe(true)
  })

  it('a maintenance reading above 0 dismisses earlier empty-pool mails for that structure', () => {
    const s = new Store(':memory:')
    const id = add(s, 'Equipment Factory')
    const ts = later()
    s.insertEvent('Testchar', maintMail('m1', 'Equipment Factory', ts))
    expect(s.structureMails()[0]!.dismissed).toBe(false)
    s.addReading(id, { surplusMaint: 5000, surplusPower: null, extractionRate: null, hopperPct: null }, ts + 10)
    expect(s.structureMails()[0]!.dismissed).toBe(true)
  })

  it('linking an unmatched mail applies it and saves the name for later mails', () => {
    const s = new Store(':memory:')
    const id = add(s, 'Gear Maker')
    s.insertEvent('Testchar', maintMail('m1', 'Equipment Factory', later()))
    const [m] = s.structureMails()
    expect(m!.structureId).toBeNull()
    s.linkMail(m!.id, id)
    const g = s.listStructures()[0]!
    expect(g.otherNames).toEqual(['Equipment Factory'])
    expect(g.latest.maint?.value).toBe(0)
    s.insertEvent('Testchar', { mailId: 'f1', timestamp: later() + 5, kind: 'factory_done', structure: 'Equipment Factory' })
    expect(s.listStructures()[0]!.state).toBe('idle') // matched by the saved name
    s.removeStructureName(id, 'Equipment Factory')
    expect(s.listStructures()[0]!.otherNames).toEqual([])
  })

  it('linking a mail older than the structure changes nothing and dismisses it', () => {
    const s = new Store(':memory:')
    s.insertEvent('Testchar', maintMail('old', 'Equipment Factory', Math.floor(Date.now() / 1000) - 86400))
    const id = add(s, 'Gear Maker')
    s.linkMail(s.structureMails()[0]!.id, id)
    expect(s.listStructures()[0]!.latest.maint).toBeNull()
    expect(s.structureMails()[0]).toMatchObject({ structureId: id, dismissed: true })
  })
})

describe('Structure transfers (Step 7)', () => {
  it('moves the structure and its lots to the new owner and keeps the history', () => {
    const s = new Store(':memory:')
    const id = s.saveStructure({ typeId: null, planet: 'Tatooine', notes: '', storage: 431000, efficiency: null, character: 'Dropper', name: 'Ore Elite 1', kind: 'harvester', lots: 3, maintPerHour: 84, powerPerHour: 165, state: 'running' })
    s.transferStructure(id, ' Holder ', 500)
    s.transferStructure(id, 'holder', 600) // already the owner: nothing
    const h = s.listStructures()[0]!
    expect(h.character).toBe('Holder')
    expect(h.transfers).toEqual([{ from: 'Dropper', to: 'Holder', ts: 500 }])
    // Mail now goes to the new owner and matches.
    s.insertEvent('Holder', { mailId: 'm1', timestamp: Math.floor(Date.now() / 1000) + 60, kind: 'structure_maint', structure: 'Ore Elite 1', planet: 'tatooine' })
    expect(s.structureMails()[0]!.structureId).toBe(id)
  })
})

describe('Houses and vendors (Step 8)', () => {
  const base = { typeId: null, notes: '', powerPerHour: null, storage: null, efficiency: null, state: 'running' as const }
  const later = () => Math.floor(Date.now() / 1000) + 60
  const vendorMail = (id: string, x: number, y: number, planet = 'Talus'): ParsedMail => ({ mailId: id, timestamp: later(), kind: 'vendor_maint', x, y, planet })

  it('matches a vendor mail by its spot and records 0 maintenance', () => {
    const s = new Store(':memory:')
    s.saveStructure({ ...base, character: 'Testchar', name: 'Shop A', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6, x: -1000, y: 500 })
    const b = s.saveStructure({ ...base, character: 'Testchar', name: 'Shop B', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6, x: 2000, y: 2000 })
    s.insertEvent('Testchar', vendorMail('v1', 2003.5, 1998.2))
    expect(s.structureMails()[0]).toMatchObject({ kind: 'vendor_maint', name: 'A vendor', structureId: b })
    expect(s.listStructures().find((x) => x.id === b)!.latest.maint?.value).toBe(0)
  })

  it('uses the only vendor on the planet when no spot is saved, and links by spot, never by the placeholder name', () => {
    const s = new Store(':memory:')
    const a = s.saveStructure({ ...base, character: 'Testchar', name: 'Shop A', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6 })
    s.insertEvent('Testchar', vendorMail('v1', 10, 20))
    expect(s.structureMails()[0]!.structureId).toBe(a)
    // A second vendor on Talus: the next mail is unclear until one is linked.
    const b = s.saveStructure({ ...base, character: 'Testchar', name: 'Shop B', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6 })
    s.insertEvent('Testchar', vendorMail('v2', 300, 400))
    const m = s.structureMails().find((x) => x.structureId == null)!
    s.linkMail(m.id, b)
    const shopB = s.listStructures().find((x) => x.id === b)!
    expect([shopB.x, shopB.y]).toEqual([300, 400])
    expect(shopB.otherNames).toEqual([])
    s.insertEvent('Testchar', vendorMail('v3', 301, 401)) // same spot: matches B now
    expect(s.structureMails().find((x) => x.id !== m.id && x.structureId === b)).toBeTruthy()
  })

  it('a reading above 0 clears vendor notices; houses keep item counts', () => {
    const s = new Store(':memory:')
    const v = s.saveStructure({ ...base, character: 'Testchar', name: 'Shop A', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6 })
    s.insertEvent('Testchar', vendorMail('v1', 1, 2))
    s.addReading(v, { surplusMaint: 45872, surplusPower: null, extractionRate: null, hopperPct: null }, later() + 10)
    expect(s.structureMails()[0]!.dismissed).toBe(true)
    const h = s.saveStructure({ ...base, character: 'Testchar', name: 'Test House', kind: 'house', planet: 'Talus', lots: 2, maintPerHour: 6, storage: 850 })
    s.addReading(h, { surplusMaint: 39460, surplusPower: null, extractionRate: null, hopperPct: null, items: 846 })
    expect(s.listStructures().find((x) => x.id === h)!.latest.items?.value).toBe(846)
  })

  it('fills in the spot of a mail stored before spots were kept', () => {
    const s = new Store(':memory:')
    s.insertEvent('Testchar', { mailId: 'old', timestamp: later(), kind: 'vendor_maint' }) // old parser: no spot
    s.dismissMail(s.structureMails()[0]!.id)
    s.insertEvent('Testchar', vendorMail('old', 5, 6)) // read again by the new parser
    const v = s.saveStructure({ ...base, character: 'Testchar', name: 'Shop A', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6 })
    s.linkMail(s.structureMails()[0]!.id, v)
    expect(s.listStructures()[0]!.x).toBe(5)
    expect(s.structureMails()[0]!.dismissed).toBe(true) // the dismissal was kept
  })

  it('linking a mail replaces a mistyped spot with the exact one, and dismissed vendor notices leave the alerts', () => {
    const s = new Store(':memory:')
    // y typed from the middle /loc number (height) instead of the last one, so the mail's spot does not match.
    const v = s.saveStructure({ ...base, character: 'Testchar', name: 'Shop A', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6, x: 1300, y: 6 })
    s.saveStructure({ ...base, character: 'Testchar', name: 'Shop B', kind: 'vendor', planet: 'Talus', lots: 0, maintPerHour: 6, x: 1293, y: 7 })
    s.insertEvent('Testchar', vendorMail('v1', 1299.2, -2349.6))
    const m = s.structureMails()[0]!
    expect(m.structureId).toBeNull()
    s.linkMail(m.id, v)
    const shopA = s.listStructures().find((x) => x.id === v)!
    expect([shopA.x, shopA.y]).toEqual([1299.2, -2349.6])
    s.insertEvent('Testchar', vendorMail('v2', 1299.2, -2349.6))
    expect(s.structureMails().find((x) => x.id !== m.id)!.structureId).toBe(v)
    s.insertEvent('Testchar', { mailId: 'e1', timestamp: later(), kind: 'vendor_empty', vendor: 'Shop A' })
    const empty = (s.vendorAlerts() as { id: number; kind: string }[]).find((a) => a.kind === 'vendor_empty')!
    s.dismissMail(empty.id)
    expect((s.vendorAlerts() as { kind: string }[]).some((a) => a.kind === 'vendor_empty')).toBe(false)
  })
})
