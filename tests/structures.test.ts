import { describe, expect, it } from 'vitest'
import { attention, DASHBOARD_HOURS, drains, forecast, formatHours, hoursWhere, lotsAfter, lotsComparable, matchStructure, needsAttention, lotsByCharacter, MAX_LOTS, parseOperateResource, resourceItemName, resourceKeyOf, groupBySet, guessCode, lotsIfPlaced, nextNames, planetsOf, setSummary, splitStructures, upkeepPerDay } from '../src/shared/structures'

describe('drains', () => {
  it('follows what the owner confirmed in game', () => {
    expect(drains('harvester', 'running')).toEqual({ maintenance: true, power: true })
    expect(drains('harvester', 'idle')).toEqual({ maintenance: true, power: false }) // turned off: no power
    expect(drains('factory', 'idle')).toEqual({ maintenance: true, power: true }) // factories always use power
    expect(drains('factory', 'packed')).toEqual({ maintenance: false, power: false })
    expect(drains('harvester', 'packed')).toEqual({ maintenance: false, power: false })
  })
})

describe('lots', () => {
  const list = [
    { id: 1, character: 'Testa', lots: 3, state: 'running' as const },
    { id: 2, character: 'Testa', lots: 3, state: 'idle' as const },
    { id: 3, character: 'Testa', lots: 1, state: 'packed' as const }, // a deed takes no lots
    { id: 4, character: 'Testb', lots: 1, state: 'running' as const }
  ]

  it('adds up placed structures per character', () => {
    expect(lotsByCharacter(list)).toEqual(new Map([['Testa', 6], ['Testb', 1]]))
    expect(MAX_LOTS).toBe(10)
  })

  it('works out the total a save would give', () => {
    expect(lotsAfter(list, { character: 'Testa', lots: 3, state: 'running' })).toBe(9) // new elite harvester
    expect(lotsAfter(list, { character: 'Testa', lots: 1, state: 'running' }, 3)).toBe(7) // placing the packed factory
    expect(lotsAfter(list, { character: 'Testa', lots: 3, state: 'packed' }, 1)).toBe(3) // packing one up frees 3
    expect(lotsAfter(list, { character: 'Testb', lots: 3, state: 'running' }, 1)).toBe(4) // moved to another character
  })
})

describe('resource names', () => {
  it('reads the Operate panel line', () => {
    expect(parseOperateResource('Fakeorite, a type of Crism Siliclastic Ore')).toEqual({ name: 'Fakeorite', type: 'Crism Siliclastic Ore' })
    expect(parseOperateResource('  Fakeorite ,  A TYPE OF  Ore ')).toEqual({ name: 'Fakeorite', type: 'Ore' })
    expect(parseOperateResource('Steel (Fakeium)')).toBeNull()
  })

  it('matches on the resource name, whatever the type part says', () => {
    expect(resourceKeyOf('Crism Siliclastic Ore (Fakeorite)')).toBe('fakeorite')
    expect(resourceKeyOf('Ore (Fakeorite)')).toBe('fakeorite') // vendor mail form
    expect(resourceKeyOf('\\#FFCC00Steel (Fakeium)\\#.')).toBe('fakeium') // the game's color codes
    expect(resourceKeyOf('Armor Powerup - Pistol Damage (7)')).toBeNull() // digits: not a resource
    expect(resourceKeyOf('Rifle Scope')).toBeNull()
  })

  it('builds the inventory name', () => {
    expect(resourceItemName(' Crism Siliclastic Ore ', 'Fakeorite')).toBe('Crism Siliclastic Ore (Fakeorite)')
  })
})

describe('countdowns', () => {
  const T = 2_000_000_000
  const H = 3600
  const harvester = {
    kind: 'harvester' as const, maintPerHour: 84, powerPerHour: 165, storage: 431046,
    history: [{ state: 'running' as const, ts: T - 100 * H }],
    latest: { maint: { value: 63367, ts: T }, power: { value: 110847, ts: T }, rate: null, hopper: null }
  }

  it("matches the game's own countdowns right after a reading", () => {
    const f = forecast(harvester, T)
    expect(formatHours(f.maintenance.hoursLeft!)).toBe('31 d 10 h') // Structure Status said 31 days, 10 h
    expect(formatHours(f.power.hoursLeft!)).toBe('27 d 23 h') // and 27 days, 23 h
    expect(f.hopper).toEqual({ hoursLeft: null, left: null, paused: false }) // no rate or hopper reading yet
  })

  it('only counts hours in a state that uses each pool', () => {
    // running 10 h, idle (off) 20 h, packed up since
    const history = [{ state: 'running' as const, ts: T }, { state: 'idle' as const, ts: T + 10 * H }, { state: 'packed' as const, ts: T + 30 * H }]
    const f = forecast({ ...harvester, history }, T + 100 * H)
    expect(f.maintenance.left).toBe(63367 - 84 * 30) // running + idle
    expect(f.power.left).toBe(110847 - 165 * 10) // running only: an idle harvester uses no power
    expect(f.maintenance.paused).toBe(true) // a deed uses nothing
    const factory = forecast({ ...harvester, kind: 'factory', history: history.slice(0, 2) }, T + 30 * H)
    expect(factory.power.left).toBe(110847 - 165 * 30) // an idle factory still uses power
    expect(factory.hopper).toBeNull()
  })

  it('fills the hopper only while running', () => {
    const history = [{ state: 'running' as const, ts: T }, { state: 'idle' as const, ts: T + 10 * H }]
    const latest = { ...harvester.latest, rate: { value: 25, ts: T }, hopper: { value: 50, ts: T } }
    const f = forecast({ ...harvester, history, latest }, T + 40 * H)
    expect(f.hopper!.left).toBe(431046 * 0.5 - 25 * 60 * 10)
    expect(f.hopper!.paused).toBe(true)
    expect(f.maintenance.left).toBe(63367 - 84 * 40)
  })

  it('reads the rate as units a minute (matches a real hopper filling 26% to 50% in about 9.5 h)', () => {
    const history = [{ state: 'running' as const, ts: T }]
    const latest = { ...harvester.latest, rate: { value: 203.35, ts: T }, hopper: { value: 50, ts: T } }
    const f = forecast({ ...harvester, storage: 486665, history, latest }, T)
    expect(f.hopper!.hoursLeft).toBeCloseTo(486665 * 0.5 / (203.35 * 60), 6) // about 20 hours, not 50 days
    expect(f.hopper!.hoursLeft!).toBeGreaterThan(19)
    expect(f.hopper!.hoursLeft!).toBeLessThan(21)
  })

  it('never goes below empty, and rates the urgency', () => {
    const f = forecast(harvester, T + 2000 * H)
    expect(f.maintenance).toMatchObject({ left: 0, hoursLeft: 0 })
    expect(formatHours(0)).toBe('empty now')
    expect(attention(47)).toBe('urgent')
    expect(attention(100)).toBe('soon')
    expect(attention(24 * 8)).toBeNull()
    expect(attention(null)).toBeNull()
  })

  it('adds up upkeep for placed structures only', () => {
    expect(upkeepPerDay([{ maintPerHour: 84, state: 'running' }, { maintPerHour: 20, state: 'idle' }, { maintPerHour: 84, state: 'packed' }])).toBe((84 + 20) * 24)
  })

  it('splits hours across state changes', () => {
    const history = [{ state: 'running' as const, ts: 0 }, { state: 'idle' as const, ts: 10 * H }, { state: 'running' as const, ts: 20 * H }]
    expect(hoursWhere(history, 5 * H, 25 * H, (s) => s === 'running')).toBe(10)
    expect(hoursWhere(history, 25 * H, 5 * H, () => true)).toBe(0)
  })
})

describe('needsAttention', () => {
  const T = 2_000_000_000
  const H = 3600
  const base = {
    kind: 'harvester' as const, maintPerHour: 100, powerPerHour: 100, storage: 1000, character: 'Testa',
    history: [{ state: 'running' as const, ts: T }],
    latest: { maint: { value: 100 * 24 * 30, ts: T }, power: { value: 100 * 24 * 30, ts: T }, rate: null, hopper: null }
  }
  it('lists what is due within a week, soonest first, skipping paused clocks', () => {
    const list = [
      { ...base, id: 1, name: 'Fine', latest: base.latest },
      { ...base, id: 2, name: 'Low power', latest: { ...base.latest, power: { value: 100 * 30, ts: T } } }, // 30 h
      { ...base, id: 3, name: 'Low maint', latest: { ...base.latest, maint: { value: 100 * 24 * 5, ts: T } } }, // 5 days
      { ...base, id: 4, name: 'Packed', history: [{ state: 'packed' as const, ts: T }], latest: { ...base.latest, maint: { value: 1, ts: T } } }
    ]
    expect(needsAttention(list, T).map((a) => [a.name, a.what, a.level])).toEqual([
      ['Low power', 'power', 'urgent'],
      ['Low maint', 'maintenance', 'soon']
    ])
    // The Dashboard window: only under 14 hours left. 30 h of power is not listed yet; 10 h is.
    expect(needsAttention(list, T, DASHBOARD_HOURS)).toEqual([])
    expect(needsAttention(list, T + 20 * H, DASHBOARD_HOURS).map((a) => [a.name, a.what])).toEqual([['Low power', 'power']])
  })
})

describe('matchStructure', () => {
  const list = [
    { id: 1, character: 'Testchar', name: 'Ore Elite', typeName: 'Elite Mineral Harvester', planet: 'Tatooine', kind: 'harvester' as const },
    { id: 2, character: 'Testchar', name: 'Gas Elite', typeName: 'Elite Mineral Harvester', planet: 'Naboo', kind: 'harvester' as const },
    { id: 3, character: 'Testchar', name: 'Test  Weapon Factory', typeName: null, planet: 'Naboo', kind: 'factory' as const },
    { id: 4, character: 'Otherchar', name: 'Ore Elite', typeName: 'Elite Mineral Harvester', planet: 'Tatooine', kind: 'harvester' as const }
  ]

  it('matches the custom name, ignoring case and spaces, for the same character only', () => {
    expect(matchStructure(list, { character: 'Testchar', name: 'test weapon factory', kind: 'factory' })).toBe(3)
    expect(matchStructure(list, { character: 'Otherchar', name: 'Ore Elite' })).toBe(4)
  })

  it('falls back to the machine type, narrowed by planet', () => {
    expect(matchStructure(list, { character: 'Testchar', name: 'Elite Mineral Harvester', planet: 'tatooine' })).toBe(1)
  })

  it('returns null when it cannot tell which one', () => {
    expect(matchStructure(list, { character: 'Testchar', name: 'Elite Mineral Harvester' })).toBeNull() // two fit
    expect(matchStructure(list, { character: 'Testchar', name: 'Ore Elite', kind: 'factory' })).toBeNull() // wrong kind
    expect(matchStructure(list, { character: 'Nobody', name: 'Ore Elite' })).toBeNull()
  })
})

describe('matchStructure with other names', () => {
  it('matches a name saved by linking a mail', () => {
    const list = [{ id: 7, character: 'Testchar', name: 'Gear Maker', typeName: null, planet: 'Talus', kind: 'factory' as const, otherNames: ['Equipment Factory'] }]
    expect(matchStructure(list, { character: 'Testchar', name: 'equipment  factory' })).toBe(7)
  })
})

describe('transfers (Step 7)', () => {
  const list = [
    { id: 1, character: 'Dropper', name: 'Ore Elite 1', typeName: 'Elite Mineral Harvester', planet: 'Tatooine', kind: 'harvester' as const },
    { id: 2, character: 'Dropper', name: 'Ore Elite 2', typeName: 'Elite Mineral Harvester', planet: 'Tatooine', kind: 'harvester' as const },
    { id: 3, character: 'Holder', name: 'Ore Elite 3', typeName: 'Elite Mineral Harvester', planet: 'Tatooine', kind: 'harvester' as const }
  ]

  it('finds a structure owned by another character when the mail went to its real owner', () => {
    // Transferred in game to 'Newowner' but not recorded in the app: the mail goes to the new owner.
    expect(matchStructure(list, { character: 'Newowner', name: 'Ore Elite 1' })).toBe(1)
  })

  it('prefers the receiving character, and an unclear owner match does not fall through to everyone', () => {
    expect(matchStructure(list, { character: 'Holder', name: 'Elite Mineral Harvester', planet: 'tatooine' })).toBe(3)
    expect(matchStructure(list, { character: 'Dropper', name: 'Elite Mineral Harvester', planet: 'tatooine' })).toBeNull()
  })

  it('compares Construction Complete lots only when no transfer touched the character after the mail', () => {
    const s = [{ transfers: [{ from: 'Dropper', to: 'Holder', ts: 200 }] }]
    expect(lotsComparable('Dropper', 100, s)).toBe(false) // handed one over after this mail
    expect(lotsComparable('Holder', 100, s)).toBe(false)
    expect(lotsComparable('Dropper', 300, s)).toBe(true) // mail after the transfer
    expect(lotsComparable('Other', 100, s)).toBe(true)
  })
})

describe('houses and vendors (Step 8)', () => {
  it('only use maintenance', () => {
    expect(drains('house', 'running')).toEqual({ maintenance: true, power: false })
    expect(drains('vendor', 'running')).toEqual({ maintenance: true, power: false })
    expect(drains('house', 'packed')).toEqual({ maintenance: false, power: false })
  })

  it('counts down a house pool like the game (39,460 at 6 an hour = 274 d 0 h)', () => {
    const now = 2_000_000_000
    const f = forecast({ kind: 'house', maintPerHour: 6, powerPerHour: null, storage: 850, history: [{ state: 'running', ts: now - 10 }],
      latest: { maint: { value: 39460, ts: now }, power: null, rate: null, hopper: null } }, now)
    expect(formatHours(f.maintenance.hoursLeft!)).toBe('274 d 0 h')
    expect(f.power.paused).toBe(true)
    expect(f.hopper).toBeNull()
  })

  it('matches by spot first, within a few metres and on the same planet', () => {
    const list = [
      { id: 1, character: 'Testchar', name: 'Shop A', typeName: null, planet: 'Talus', kind: 'vendor' as const, x: 100, y: 100 },
      { id: 2, character: 'Testchar', name: 'Shop B', typeName: null, planet: 'Naboo', kind: 'vendor' as const, x: 100, y: 100 }
    ]
    expect(matchStructure(list, { character: 'Testchar', name: '', planet: 'talus', kind: 'vendor', x: 104, y: 97 })).toBe(1)
    expect(matchStructure(list, { character: 'Testchar', name: '', planet: 'talus', kind: 'vendor', x: 150, y: 100 })).toBeNull() // too far, two vendors
  })
})

describe('Structures tab filters', () => {
  const list = [
    { id: 1, character: 'Testa', kind: 'harvester' as const, planet: 'Yavin', state: 'running' as const },
    { id: 2, character: 'Testb', kind: 'harvester' as const, planet: 'yavin ', state: 'idle' as const },
    { id: 3, character: 'Testa', kind: 'factory' as const, planet: 'Talus', state: 'running' as const },
    { id: 4, character: 'Testa', kind: 'harvester' as const, planet: '', state: 'packed' as const }
  ]
  const ids = (r: { placed: { id: number }[]; deeds: { id: number }[] }) => [r.placed.map((s) => s.id), r.deeds.map((s) => s.id)]

  it('puts packed-up structures in deeds', () => {
    expect(ids(splitStructures(list, { character: '', kind: '', planet: '' }))).toEqual([[1, 2, 3], [4]])
  })
  it('filters by character, kind and planet (planet ignores case and spaces)', () => {
    expect(ids(splitStructures(list, { character: 'Testa', kind: '', planet: '' }))).toEqual([[1, 3], [4]])
    expect(ids(splitStructures(list, { character: '', kind: 'factory', planet: '' }))).toEqual([[3], []])
    expect(ids(splitStructures(list, { character: '', kind: '', planet: 'Yavin' }))).toEqual([[1, 2], []])
  })
  it('lists placed planets once, A-Z', () => {
    expect(planetsOf(list)).toEqual(['Talus', 'Yavin'])
  })
})

describe('sets (groups plan, Step 2)', () => {
  const m = (id: number, setId: number | null, setName: string | null) => ({ id, setId, setName })
  it('groups by set, sets A-Z, no set last, keeping order inside', () => {
    const g = groupBySet([m(1, 2, 'mineral'), m(2, null, null), m(3, 1, 'Chemical'), m(4, 2, 'mineral')])
    expect(g.map((x) => [x.setId, x.name, x.members.map((s) => s.id)])).toEqual([[1, 'Chemical', [3]], [2, 'mineral', [1, 4]], [null, '', [2]]])
    expect(groupBySet([m(1, null, null)])).toHaveLength(1)
    expect(groupBySet([])).toEqual([])
  })

  it('sums up planets, resources and the soonest countdown', () => {
    const now = 2_000_000_000
    const h = (id: number, planet: string, res: string | null, hopperPct: number | null) => ({
      id, name: `H${id}`, character: 'Testa', planet, resource: res ? { name: res } : null,
      kind: 'harvester' as const, maintPerHour: 78, powerPerHour: 165, storage: 100_000,
      history: [{ state: 'running' as const, ts: now - 3600 }],
      latest: { maint: null, power: null, rate: hopperPct == null ? null : { value: 1000 / 60, ts: now }, hopper: hopperPct == null ? null : { value: hopperPct, ts: now } }
    })
    const sum = setSummary([h(1, 'Yavin', 'Fakeorite', 10), h(2, 'yavin', 'fakeorite', 95), h(3, 'Talus', null, null)], now)
    expect(sum.planets).toEqual(['Yavin', 'Talus'])
    expect(sum.resources).toEqual(['Fakeorite'])
    expect(sum.soonest).toMatchObject({ name: 'H2', what: 'hopper' })
    expect(setSummary([h(1, 'Yavin', 'Fakeorite', null)], now).soonest).toBeNull()
  })
})

describe('lotsIfPlaced (groups plan, Step 3)', () => {
  const list = [
    { id: 1, character: 'Testa', lots: 3, state: 'running' as const },
    { id: 2, character: 'Testa', lots: 3, state: 'packed' as const },
    { id: 3, character: 'Testa', lots: 5, state: 'running' as const },
    { id: 4, character: 'Testb', lots: 3, state: 'packed' as const },
    { id: 5, character: 'Testc', lots: 12, state: 'running' as const }
  ]
  it('counts placed ones plus the ones being placed, only for characters the placement touches', () => {
    expect([...lotsIfPlaced(list, [1, 2, 4])]).toEqual([['Testa', 11], ['Testb', 3]])
    expect([...lotsIfPlaced(list, [])]).toEqual([])
  })
})

describe('add several at once (groups plan, Step 4)', () => {
  it('guesses a character code from its names, else from its capitals', () => {
    expect(guessCode('Testa Bravo', ['Ore Harvester - QX1', 'Ore Harvester - QX2', 'House - Z'])).toBe('QX')
    expect(guessCode('Testa Bravo', ['Big House'])).toBe('TB')
    expect(guessCode('TestaBravo', [])).toBe('TB')
    expect(guessCode('testa', [])).toBe('TE')
  })
  it('numbers after the highest taken name for that base and code', () => {
    const taken = ['Ore Harvester - XY', 'ore harvester - xy3', 'Ore Harvester - QX7', 'Gas Harvester - XY9']
    expect(nextNames(taken, 'Ore Harvester', 'XY', 2)).toEqual(['Ore Harvester - XY4', 'Ore Harvester - XY5'])
    expect(nextNames([], ' Ore Harvester ', 'QX', 1)).toEqual(['Ore Harvester - QX1'])
    expect(nextNames(taken, 'Ore Harvester', 'XY', 0)).toEqual([])
  })
})
