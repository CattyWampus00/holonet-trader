import { useEffect, useState } from 'react'
import type { HarvesterResource, MachineType, MachineTypeInput, Structure, StructureInput, StructureMail, StructureReading } from '@shared/types'
import {
  attention, type Countdown, forecast, formatHours, KIND_LABEL, KINDS, lotsAfter, lotsByCharacter, lotsComparable, MAX_LOTS, nearlyFull, parseOperateResource,
  groupBySet, guessCode, lotsIfPlaced, nextNames, planetsOf, type SetGroup, usesLots, POOL_LABEL, setSummary, splitStructures, stateLabel, statesFor, type StructureFilter, type StructureKind, type StructureState, upkeepPerDay, usesPower
} from '@shared/structures'
import { api, credits } from '../api'

interface Props { version: number; characters: string[]; onChange: () => void }

const NO_FILTER: StructureFilter = { character: '', kind: '', planet: '' }
const HEAD = <tr><th>Structure</th><th>Character</th><th>Planet</th><th>State</th><th>Countdowns</th><th /></tr>

const blankType: MachineTypeInput = { name: '', kind: 'harvester', lots: 3, maintPerHour: null, powerPerHour: null, storage: null, efficiency: null }

/** Which set headers are open, remembered on this PC only. Sets start closed; "Not in a set" starts open. */
const OPEN_KEY = 'structures.openSets'
function loadOpen(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') as Record<string, boolean> } catch { return {} }
}

/** "3 h ago" style age of a unix time. */
function ago(ts: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts)
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

/** Confirm before a save that puts a character over the game's lot limit (the app's list may be out of date). */
function lotsOk(all: Structure[], next: { character: string; lots: number; state: StructureState }, id?: number): boolean {
  const total = lotsAfter(all, next, id)
  return total <= MAX_LOTS || confirm(`This puts ${next.character} at ${total} / ${MAX_LOTS} lots. The game allows ${MAX_LOTS}.\n\nSave anyway?`)
}

export default function Structures({ version, characters, onChange }: Props) {
  const [types, setTypes] = useState<MachineType[]>([])
  const [list, setList] = useState<Structure[]>([])
  const [editingType, setEditingType] = useState<MachineTypeInput | null>(null)
  const [editing, setEditing] = useState<StructureInput | null>(null)
  const [reading, setReading] = useState<Structure | null>(null)
  const [choosing, setChoosing] = useState<Structure | null>(null)
  const [emptying, setEmptying] = useState<Structure | null>(null)
  const [packingOne, setPackingOne] = useState<Structure | null>(null)
  const [notice, setNotice] = useState('')
  const [transferring, setTransferring] = useState<Structure | null>(null)
  /** Shown in the structure form when it was opened from a Construction Complete mail. */
  const [editingHint, setEditingHint] = useState('')
  const [vendorNames, setVendorNames] = useState<string[]>([])

  const transfer = async (s: Structure, to: string) => {
    if (!lotsOk(list, { character: to.trim(), lots: s.lots, state: s.state })) return false
    await api.transferStructure(s.id, to)
    setNotice(`${s.name} now belongs to ${to.trim()}. Its ${s.lots} lot${s.lots === 1 ? '' : 's'} moved with it.`)
    onChange()
    return true
  }

  useEffect(() => {
    api.machineTypes().then(setTypes)
    api.structures().then(setList)
    api.structureMails().then(setMails)
    api.vendorNames().then(setVendorNames)
  }, [version])
  const now = useNow()
  const [mails, setMails] = useState<StructureMail[]>([])
  const [filter, setFilter] = useState<StructureFilter>(NO_FILTER) // not remembered: the tab always opens on everything
  const [showDeeds, setShowDeeds] = useState(false)

  const used = lotsByCharacter(list)
  const people = [...new Set([...list.map((s) => s.character)])].sort((a, b) => a.localeCompare(b))
  const charOptions = [...new Set([...characters, ...people])].sort((a, b) => a.localeCompare(b))
  const planets = planetsOf(list)
  const { placed, deeds } = splitStructures(list, filter)
  // Sets whose members are all packed up still get a header, so New spawn can place them again.
  const groups = groupBySet([...placed, ...deeds]).filter((g) => g.setId != null || g.members.some((m) => usesLots(m.state)))
  const [spawning, setSpawning] = useState<SetGroup<Structure> | null>(null)
  const [addingSeveral, setAddingSeveral] = useState(false)
  const [readingSet, setReadingSet] = useState<SetGroup<Structure> | null>(null)
  const [packing, setPacking] = useState<SetGroup<Structure> | null>(null)
  const setNames = [...new Set(list.map((x) => x.setName).filter((n): n is string => !!n))].sort((a, b) => a.localeCompare(b))

  const [openSets, setOpenSets] = useState(loadOpen)
  const isOpen = (key: string) => openSets[key] ?? key === 'none'
  const toggle = (key: string) => setOpenSets((cur) => {
    const next = { ...cur, [key]: !(cur[key] ?? key === 'none') }
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)) } catch { /* not saved: fine */ }
    return next
  })
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null)
  const rename = (id: number, name: string) => setRenaming({ id, name })

  const changeState = async (s: Structure, state: StructureState) => {
    if (!lotsOk(list, { character: s.character, lots: s.lots, state }, s.id)) return
    if (state === 'packed' && s.kind === 'harvester' && s.resource) { setPackingOne(s); return }
    if (state === 'packed' && (s.resource || s.planet)) {
      const ends = [s.resource && `its resource ${s.resource.name} ends (kept in its Resource history)`, s.planet && `its planet (${s.planet}) clears`].filter(Boolean).join(' and ')
      if (!confirm(`Pack up ${s.name}? ${ends[0]!.toUpperCase()}${ends.slice(1)}. It moves to Deeds.`)) return
    }
    await api.setStructureState(s.id, state)
    onChange()
  }
  const newStructure = (): StructureInput => ({
    character: charOptions[0] ?? '', typeId: null, name: '', kind: 'harvester', planet: '', notes: '', setName: '',
    lots: 3, maintPerHour: null, powerPerHour: null, storage: null, efficiency: null, state: 'running'
  })

  /** One structure row, used by the placed table and the Deeds table. */
  const row = (s: Structure) => {
    const r = s.lastReading
    return (
      <tr key={s.id}>
        <td>
          {s.name}
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
            {s.typeName ?? KIND_LABEL[s.kind]}{s.kind !== 'vendor' && ` · ${s.lots} lot${s.lots === 1 ? '' : 's'}`}
          </div>
          {s.otherNames.map((n) => (
            <div key={n} className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              also matches mail "{n}"{' '}
              <button className="btn ghost" style={{ padding: '0 6px', fontSize: 11 }} title="Stop matching this name"
                onClick={async () => { if (confirm(`Stop matching mails named "${n}" to ${s.name}?`)) { await api.removeStructureName(s.id, n); onChange() } }}>✕</button>
            </div>
          ))}
          {s.kind === 'harvester' && (
            <div style={{ fontSize: 12, marginTop: 2 }}>
              {s.resource
                ? <>Extracting {s.resource.name} <span className="muted">({s.resource.type}{s.resource.concentration != null ? `, ${s.resource.concentration}%` : ''})</span></>
                : <span className="muted">No resource set</span>}
            </div>
          )}
          {s.setName && s.state === 'packed' && <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>Set: {s.setName}</div>}
        </td>
        <td>
          {s.character}
          {s.transfers.length > 0 && (
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>from {s.transfers[s.transfers.length - 1]!.from}, {ago(s.transfers[s.transfers.length - 1]!.ts)}</div>
          )}
        </td>
        <td>{s.planet}</td>
        <td>
          {statesFor(s.kind).length > 1
            ? (
              <select value={s.state} onChange={(e) => changeState(s, e.target.value as StructureState)}>
                {statesFor(s.kind).map((st) => <option key={st} value={st}>{stateLabel(s.kind, st)}</option>)}
              </select>
            )
            : stateLabel(s.kind, s.state)}
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>since {ago(s.stateSince)}</div>
        </td>
        <td>
          <Countdowns s={s} now={now} />
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>{r ? `last reading ${ago(r.ts)}` : 'no reading yet'}</div>
        </td>
        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
          {s.kind === 'harvester' && <>
            <button className="btn ghost" onClick={() => setChoosing(s)}>Resource</button>{' '}
            <button className="btn ghost" disabled={!s.resource} title={s.resource ? '' : 'Set the resource first'} onClick={() => setEmptying(s)}>Empty hopper</button>{' '}
          </>}
          <button className="btn ghost" onClick={() => setReading(s)}>Reading</button>{' '}
          <button className="btn ghost" title="Record a /transferStructure to another character" onClick={() => setTransferring(s)}>Transfer</button>{' '}
          <button className="btn ghost" onClick={() => setEditing({ ...s })}>Edit</button>
        </td>
      </tr>
    )
  }

  return (
    <>
      <h2>Structures</h2>
      <div className="row">
        <button className="btn" onClick={() => setEditing(newStructure())}>Add structure</button>
        <button className="btn ghost" title="Several of one saved type on one or more characters" onClick={() => setAddingSeveral(true)}>Add several</button>
        <button className="btn ghost" onClick={() => setEditing({ ...newStructure(), kind: 'vendor', lots: 0 })}>Add vendor</button>
        <button className="btn ghost" onClick={() => setEditingType({ ...blankType })}>Add saved type</button>
        <span className="muted">Copy the numbers from the game's Structure Status or Vendor Status window (and the Operate panel for harvesters). They already include your modifiers.</span>
      </div>

      {notice && (
        <div className="banner row" style={{ justifyContent: 'space-between' }}>
          <span>{notice}</span>
          <button className="btn ghost" onClick={() => setNotice('')}>OK</button>
        </div>
      )}

      <MailPanel
        mails={mails}
        list={list}
        used={used}
        onAdd={(m) => {
          // Pre-fill from the mail; a machine type with the same name fills in its stats too.
          const t = types.find((x) => x.name.toLowerCase() === m.name.toLowerCase())
          setEditingHint(`Dropped by ${m.character}. If you handed it over with /transferStructure, put the new owner in Owner.`)
          setEditing({
            ...newStructure(), character: m.character, name: m.name,
            ...(t ? { typeId: t.id, kind: t.kind, lots: t.lots, maintPerHour: t.maintPerHour, powerPerHour: t.powerPerHour, storage: t.storage, efficiency: t.efficiency } : {})
          })
        }}
        onDismiss={async (m) => { await api.dismissMail(m.id); onChange() }}
        onTransfer={(s, to) => { void transfer(s, to) }}
        onLink={async (m, id) => {
          const s = list.find((x) => x.id === id)!
          await api.linkMail(m.id, id)
          setNotice(`Linked to ${s.name}. Later mails named "${m.name}" will match it too.`)
          onChange()
        }}
      />

      {people.length > 0 && (
        <div className="stats" style={{ marginBottom: 16 }}>
          <div className="card">
            <div className="label">Upkeep</div>
            <div className="value">{credits(upkeepPerDay(list))}</div>
            <div className="sub">credits a day, about {credits(upkeepPerDay(list) * 30)} a month</div>
          </div>
          {people.map((c) => {
            const n = used.get(c) ?? 0
            return (
              <div className="card" key={c}>
                <div className="label">{c}</div>
                <div className={'value' + (n > MAX_LOTS ? ' neg' : '')}>{n} / {MAX_LOTS}</div>
                <div className="sub">lots used, {Math.max(0, MAX_LOTS - n)} free</div>
              </div>
            )
          })}
        </div>
      )}

      {list.length > 0 && (
        <div className="filters">
          <label className="charselect">
            <span className="muted">Character</span>
            <select value={filter.character} onChange={(e) => setFilter({ ...filter, character: e.target.value })}>
              <option value="">All</option>
              {people.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="charselect">
            <span className="muted">Kind</span>
            <select value={filter.kind} onChange={(e) => setFilter({ ...filter, kind: e.target.value as StructureKind | '' })}>
              <option value="">All</option>
              {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </label>
          <label className="charselect">
            <span className="muted">Planet</span>
            <select value={filter.planet} onChange={(e) => setFilter({ ...filter, planet: e.target.value })}>
              <option value="">All</option>
              {planets.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
          {(filter.character || filter.kind || filter.planet) && (
            <button className="btn ghost" onClick={() => setFilter(NO_FILTER)}>Show all</button>
          )}
        </div>
      )}

      <div className="panel scroll">
        <table>
          <thead>{HEAD}</thead>
          {groups.map((g) => {
            const key = g.setId == null ? 'none' : String(g.setId)
            const open = isOpen(key)
            // With no sets at all the list looks as it always did: no header.
            const live = g.members.filter((m) => usesLots(m.state))
            if (g.setId == null && groups.length === 1) return <tbody key={key}>{live.map(row)}</tbody>
            const sum = setSummary(live, now)
            const chars = new Set(g.members.map((m) => m.character)).size
            const packedUp = g.members.length - live.length
            return (
              <tbody key={key}>
                <tr style={{ background: 'var(--panel2)' }}>
                  <td colSpan={2}>
                    <button className="setbtn" aria-expanded={open} onClick={() => toggle(key)}>
                      <span aria-hidden="true">{open ? '▾ ' : '▸ '}</span>{g.setId == null ? 'Not in a set' : g.name}
                    </button>
                    <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                      {live.length} placed{packedUp > 0 && ` · ${packedUp} packed up`} · {chars} character{chars === 1 ? '' : 's'}
                      {sum.resources.length > 0 && <> · {sum.resources.length === 1 ? `Extracting ${sum.resources[0]}` : `${sum.resources.length} resources: ${sum.resources.join(', ')}`}</>}
                    </div>
                  </td>
                  <td>{sum.planets.length > 2 ? `${sum.planets.length} planets` : sum.planets.join(', ')}</td>
                  <td />
                  <td>
                    {sum.soonest && (
                      <div style={{ fontSize: 13, ...urgencyStyle(sum.soonest.hoursLeft, false) }}>
                        {POOL_LABEL[sum.soonest.what]}: {formatHours(sum.soonest.hoursLeft)}
                        <div className="muted" style={{ fontSize: 12 }}>{sum.soonest.name}</div>
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {g.setId != null && <>
                      {/* Harvesters move to a new spawn; houses, vendors and factories are only placed (when some are packed up). */}
                      {g.members.some((m) => m.kind === 'harvester') && (
                        <><button className="btn ghost" title="Place the set on a new planet and resource" onClick={() => setSpawning(g)}>New spawn</button>{' '}</>
                      )}
                      {!g.members.some((m) => m.kind === 'harvester') && g.members.some((m) => !usesLots(m.state)) && (
                        <><button className="btn ghost" title="Place the packed-up ones on a planet" onClick={() => setSpawning(g)}>Place</button>{' '}</>
                      )}
                      {live.length > 0 && <>
                        <button className="btn ghost" title="One round of readings for every placed structure in the set" onClick={() => setReadingSet(g)}>Readings</button>{' '}
                        <button className="btn ghost" title="Pack up every placed structure in the set" onClick={() => setPacking(g)}>Pack up</button>{' '}
                      </>}
                      <button className="btn ghost" onClick={() => rename(g.setId!, g.name)}>Rename</button>
                    </>}
                  </td>
                </tr>
                {open && live.map(row)}
              </tbody>
            )
          })}
          <tbody>
            {!list.length && (
              <tr><td colSpan={6} className="muted">
                No structures yet. Save a type first (its fixed stats), then add each harvester, factory, house or vendor you have.
              </td></tr>
            )}
            {list.length > 0 && !placed.length && (
              <tr><td colSpan={6} className="muted">No placed structures match these filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {deeds.length > 0 && <>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3>Deeds: packed up ({deeds.length})</h3>
          <button className="btn ghost" onClick={() => setShowDeeds(!showDeeds)}>{showDeeds ? 'Hide' : 'Show'}</button>
        </div>
        {showDeeds && (
          <div className="panel scroll">
            <p className="muted" style={{ marginTop: 0 }}>
              Packed-up structures use no lots and their countdowns are paused. Packing up ended each harvester's resource
              (it stays in its Resource history) and cleared its planet. To place one again, set it to Running, then fill in
              its planet (Edit) and resource.
            </p>
            <table>
              <thead>{HEAD}</thead>
              <tbody>{deeds.map(row)}</tbody>
            </table>
          </div>
        )}
      </>}

      {readingSet && (
        <SetReadingsModal
          group={readingSet}
          onClose={() => setReadingSet(null)}
          onSave={async (many) => {
            const n = await api.addReadings(many)
            setReadingSet(null)
            setNotice(`Saved ${n} reading${n === 1 ? '' : 's'} for ${readingSet.name}.`)
            onChange()
          }}
        />
      )}
      {addingSeveral && (
        <AddSeveralModal
          types={types}
          all={list}
          characters={charOptions}
          setNames={setNames}
          planets={planets}
          onClose={() => setAddingSeveral(false)}
          onSave={async (many, resource) => {
            await api.saveStructures(many, resource)
            setAddingSeveral(false)
            setNotice(`Added ${many.length}: ${many[0]!.name}${many.length > 1 ? ` to ${many[many.length - 1]!.name}` : ''}.`)
            onChange()
          }}
        />
      )}
      {spawning && (
        <NewSpawnModal
          group={spawning}
          all={list}
          planets={planets}
          onClose={() => setSpawning(null)}
          onSave={async (input, archiveItemIds) => {
            const n = await api.newSpawn(spawning.setId!, input)
            for (const id of archiveItemIds) await api.setArchived(id, true)
            setSpawning(null)
            setNotice(`Placed ${n} in ${spawning.name} on ${input.planet.trim()}${input.resource ? `, extracting ${input.resource.name}` : ''}.`)
            onChange()
          }}
        />
      )}
      {packing && (
        <PackUpSetModal
          group={packing}
          onClose={() => setPacking(null)}
          onSave={async (archiveItemIds, totals) => {
            const n = await api.packUpSet(packing.setId!, totals)
            for (const id of archiveItemIds) await api.setArchived(id, true)
            setPacking(null)
            setNotice(`Packed up ${n} in ${packing.name}. They are under Deeds.`)
            onChange()
          }}
        />
      )}
      {renaming && (
        <RenameSetModal
          name={renaming.name}
          onClose={() => setRenaming(null)}
          onSave={async (to) => {
            await api.renameSet(renaming.id, to)
            setRenaming(null)
            onChange()
          }}
        />
      )}

      <h3>Saved types</h3>
      <div className="panel scroll">
        <p className="muted" style={{ marginTop: 0 }}>
          Your saved fixed stats. Pick one when adding a structure and its numbers fill in. Editing a type does not change structures already added.
        </p>
        <table>
          <thead><tr><th>Name</th><th>Kind</th><th className="num">Lots</th><th className="num">Maint. / h</th><th className="num">Power / h</th><th className="num">Storage</th><th className="num">Efficiency</th><th /></tr></thead>
          <tbody>
            {types.map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td>
                <td>{KIND_LABEL[t.kind]}</td>
                <td className="num">{t.lots}</td>
                <td className="num">{t.maintPerHour ?? ''}</td>
                <td className="num">{t.powerPerHour ?? ''}</td>
                <td className="num">{t.storage != null ? credits(t.storage) : ''}</td>
                <td className="num">{t.efficiency ?? ''}</td>
                <td style={{ textAlign: 'right' }}><button className="btn ghost" onClick={() => setEditingType({ ...t })}>Edit</button></td>
              </tr>
            ))}
            {!types.length && <tr><td colSpan={8} className="muted">No saved types yet.</td></tr>}
          </tbody>
        </table>
      </div>

      {editingType && (
        <TypeModal
          type={editingType}
          onClose={() => setEditingType(null)}
          onSave={async (t) => { await api.saveMachineType(t); setEditingType(null); onChange() }}
          onDelete={editingType.id ? async () => { await api.deleteMachineType(editingType.id!); setEditingType(null); onChange() } : undefined}
        />
      )}
      {transferring && (
        <TransferModal
          structure={transferring}
          characters={charOptions}
          onClose={() => setTransferring(null)}
          onSave={async (to) => { if (await transfer(transferring, to)) setTransferring(null) }}
        />
      )}
      {editing && (
        <StructureModal
          structure={editing}
          setNames={setNames}
          types={types}
          characters={charOptions}
          vendorNames={vendorNames.filter((n) => !list.some((x) => x.kind === 'vendor' && x.name.toLowerCase() === n.toLowerCase()))}
          takenNames={new Set(list.filter((x) => x.id !== editing.id).map((x) => x.name.replace(/\s+/g, ' ').trim().toLowerCase()))}
          hint={editingHint}
          onClose={() => { setEditing(null); setEditingHint('') }}
          onSave={async (s) => {
            const state = s.id ? list.find((x) => x.id === s.id)!.state : (s.state ?? 'running')
            if (!lotsOk(list, { character: s.character.trim(), lots: s.lots, state }, s.id)) return
            await api.saveStructure(s); setEditing(null); setEditingHint(''); onChange()
          }}
          onSaveType={async (t) => { await api.saveMachineType(t); onChange() }}
          onDelete={editing.id ? async () => { await api.deleteStructure(editing.id!); setEditing(null); onChange() } : undefined}
        />
      )}
      {choosing && (
        <ResourceModal
          structure={choosing}
          onClose={() => setChoosing(null)}
          onSave={async (res, archiveItemId) => {
            await api.setHarvesterResource(choosing.id, res)
            if (archiveItemId != null) await api.setArchived(archiveItemId, true)
            setChoosing(null)
            onChange()
          }}
        />
      )}
      {emptying && emptying.resource && (
        <EmptyModal
          structure={emptying}
          onClose={() => setEmptying(null)}
          onSave={async (r) => {
            await api.emptyHopper(emptying.id, r)
            setEmptying(null)
            setNotice(`Emptied ${emptying.name}. Its hopper reads 0% and the countdowns restart.`)
            onChange()
          }}
        />
      )}
      {packingOne && packingOne.resource && (
        <PackUpOneModal
          structure={packingOne}
          onClose={() => setPackingOne(null)}
          onSave={async (total) => {
            const r = await api.packUp(packingOne.id, total)
            setPackingOne(null)
            setNotice(r ? `Packed up ${packingOne.name}. Added ${credits(total!)} units to ${r.itemName}${r.created ? ' (new inventory item)' : ''}.` : `Packed up ${packingOne.name}. It is under Deeds.`)
            onChange()
          }}
        />
      )}
      {reading && (
        <ReadingModal
          structure={reading}
          onClose={() => setReading(null)}
          onSave={async (r) => { await api.addReading(reading.id, r); setReading(null); onChange() }}
        />
      )}
    </>
  )
}

/**
 * Structure mails from the last 14 days. Matched mails say what they changed; unmatched ones say so, so the
 * player can rename the structure in the app to the name the game uses. Construction mails offer "Add" and
 * compare the game's lots left with the app's count (only the newest one per character, since older ones are stale).
 */
function MailPanel({ mails, list, used, onAdd, onDismiss, onLink, onTransfer }: {
  mails: StructureMail[]; list: Structure[]; used: Map<string, number>
  onAdd: (m: StructureMail) => void; onDismiss: (m: StructureMail) => void; onLink: (m: StructureMail, structureId: number) => void
  onTransfer: (s: Structure, to: string) => void
}) {
  // A matched mail that went to someone other than the app's owner: the owner gets the mail, so it was probably
  // transferred in game without being recorded here.
  const movedTo = (m: StructureMail) => {
    const s = list.find((x) => x.id === m.structureId)
    return s && m.kind !== 'construction' && s.character.toLowerCase() !== m.character.toLowerCase() ? s : null
  }
  const [showDismissed, setShowDismissed] = useState(false)
  if (!mails.length) return null
  const open = mails.filter((m) => !m.dismissed)
  const dismissedCount = mails.length - open.length
  const shown = showDismissed ? mails : open
  const newestBuild = new Map<string, number>()
  for (const m of mails) if (m.kind === 'construction' && !newestBuild.has(m.character)) newestBuild.set(m.character, m.id)
  const nameOf = (m: StructureMail) => list.find((s) => s.id === m.structureId)?.name ?? m.name
  const text = (m: StructureMail) => {
    if (m.kind === 'factory_done') {
      return m.structureId != null ? `${nameOf(m)} stopped making items. Set to Idle.` : `A factory named "${m.name}" stopped making items. No structure in the app has that name.`
    }
    if (m.kind === 'structure_maint') {
      return m.structureId != null
        ? `${nameOf(m)} has an empty maintenance pool. The game is taking upkeep from your bank.`
        : `"${m.name}"${m.planet ? ` on ${m.planet}` : ''} has an empty maintenance pool (bank is paying). No structure in the app matched it.`
    }
    if (m.kind === 'vendor_maint') {
      return m.structureId != null
        ? `Vendor ${nameOf(m)} has an empty maintenance pool. It is deactivated, and it and its items can be destroyed: add maintenance now.`
        : `A vendor${m.planet ? ` on ${m.planet}` : ''} has an empty maintenance pool and is deactivated; it and its items can be destroyed. No vendor in the app matched it (the mail gives only its spot).`
    }
    let t = `Construction of ${m.name} complete. The game says ${m.lotsLeft} lot${m.lotsLeft === 1 ? '' : 's'} left.`
    if (newestBuild.get(m.character) === m.id && m.lotsLeft != null && lotsComparable(m.character, m.ts, list)) {
      const appLeft = MAX_LOTS - (used.get(m.character) ?? 0)
      if (appLeft !== m.lotsLeft) t += ` The app counts ${appLeft} left, so a structure may be missing or not packed up here.`
    }
    return t
  }
  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h3>From your mail{open.length > 0 ? ` (${open.length})` : ''}</h3>
        <span className="row" style={{ gap: 8 }}>
          {open.length === 0 && <span className="muted">Nothing new.</span>}
          {open.length > 1 && <button className="btn ghost" onClick={() => { for (const m of open) onDismiss(m) }}>Dismiss all</button>}
          {dismissedCount > 0 && (
            <button className="btn ghost" onClick={() => setShowDismissed(!showDismissed)}>
              {showDismissed ? 'Hide dismissed' : `Show dismissed (${dismissedCount})`}
            </button>
          )}
        </span>
      </div>
      {shown.length > 0 && <div className="panel scroll" style={{ marginBottom: 16, maxHeight: 220 }}>
        <table>
          <tbody>
            {shown.map((m) => (
              <tr key={m.id} style={m.dismissed ? { opacity: 0.55 } : undefined}>
                <td className="muted" style={{ whiteSpace: 'nowrap' }}>{ago(m.ts)}</td>
                <td>{m.character}</td>
                <td style={(m.kind === 'structure_maint' || m.kind === 'vendor_maint') && !m.dismissed ? { color: 'var(--bad)' } : undefined}>
                  {text(m)}{m.dismissed && <span className="muted"> (dismissed)</span>}
                  {movedTo(m) && (
                    <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                      Owned by {movedTo(m)!.character} in the app, but the mail went to {m.character}.
                    </div>
                  )}
                </td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {movedTo(m) && <button className="btn ghost" onClick={() => onTransfer(movedTo(m)!, m.character)}>Record transfer</button>}{' '}
                  {m.kind !== 'construction' && m.structureId == null && list.length > 0 && (
                    <select value="" title="Which structure is this mail about? Its name is saved so later mails match." onChange={(e) => e.target.value && onLink(m, Number(e.target.value))}>
                      <option value="">Link to…</option>
                      {list.filter((s) => (m.kind !== 'factory_done' || s.kind === 'factory') && (m.kind === 'vendor_maint') === (s.kind === 'vendor')).map((s) => (
                        <option key={s.id} value={s.id}>{s.name} ({s.character})</option>
                      ))}
                    </select>
                  )}{' '}
                  {m.kind === 'construction' && <button className="btn ghost" onClick={() => onAdd(m)}>Add</button>}{' '}
                  {!m.dismissed && <button className="btn ghost" onClick={() => onDismiss(m)}>Dismiss</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
    </>
  )
}

/** Record a /transferStructure: the structure and its lots go to another character (no mail shows this in game). */
function TransferModal({ structure, characters, onClose, onSave }: {
  structure: Structure; characters: string[]; onClose: () => void; onSave: (to: string) => void
}) {
  const [to, setTo] = useState('')
  const same = to.trim().toLowerCase() === structure.character.toLowerCase()
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ marginTop: 0 }}>Transfer {structure.name}</h3>
        <p className="muted" style={{ marginTop: 0 }}>
          After <code>/transferStructure</code> in game, the new owner holds its {structure.lots} lot{structure.lots === 1 ? '' : 's'} and gets its mail.
          Its stats and bonuses stay the same.
        </p>
        <label>Now owned by {structure.character}. New owner</label>
        <input list="transfer-characters" value={to} autoFocus onChange={(e) => setTo(e.target.value)} />
        <datalist id="transfer-characters">{characters.filter((c) => c !== structure.character).map((c) => <option key={c} value={c} />)}</datalist>
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={!to.trim() || same} onClick={() => onSave(to)}>Transfer</button>
        </div>
      </div>
    </div>
  )
}

/** Current unix time, updated every minute so countdowns tick while the tab is open. */
export function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 60_000)
    return () => clearInterval(t)
  }, [])
  return now
}

/** Color for a countdown: red under 2 days, amber under 7, muted when paused. */
const urgencyStyle = (hoursLeft: number | null, paused: boolean) => {
  if (paused) return { color: 'var(--muted)' }
  const a = attention(hoursLeft)
  return a === 'urgent' ? { color: 'var(--bad)', fontWeight: 600 } : a === 'soon' ? { color: 'var(--warn)' } : {}
}

/** Maintenance, power and (for harvesters) hopper countdowns for one structure. */
function Countdowns({ s, now }: { s: Structure; now: number }) {
  const f = forecast(s, now)
  const line = (label: string, c: Countdown | null) => {
    if (!c || (c.paused && c.hoursLeft == null)) return null // a stopped clock with no number has nothing to say
    return (
      <div style={{ fontSize: 13, ...urgencyStyle(c.hoursLeft, c.paused) }}>
        {label}: {c.hoursLeft == null ? <span className="muted">needs a reading</span> : formatHours(c.hoursLeft)}
        {c.paused && c.hoursLeft != null ? ' (paused)' : ''}
      </div>
    )
  }
  return (
    <>
      {line('Maint.', f.maintenance)}
      {line('Power', f.power)}
      {line('Hopper full', f.hopper)}
      {s.kind === 'house' && s.latest.items && (
        <div style={{ fontSize: 13, ...(nearlyFull(s.latest.items.value, s.storage) ? { color: 'var(--warn)' } : {}) }}>
          Items: {credits(s.latest.items.value)}{s.storage ? ` / ${credits(s.storage)}` : ''}{nearlyFull(s.latest.items.value, s.storage) ? ' (nearly full)' : ''}
        </div>
      )}
      {s.kind === 'vendor' && s.latest.items && <div style={{ fontSize: 13 }}>Items for sale: {credits(s.latest.items.value)}</div>}
    </>
  )
}

/** Number box where empty means "not entered" (null), not 0. */
function NumField({ label, value, onChange, step, signed }: { label: string; value: number | null; onChange: (v: number | null) => void; step?: string; signed?: boolean }) {
  return (
    <>
      <label>{label}</label>
      <input type="number" min={signed ? undefined : 0} step={step ?? 'any'} value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? null : signed ? Number(e.target.value) : Math.max(0, Number(e.target.value)))} />
    </>
  )
}

function KindSelect({ value, onChange }: { value: StructureKind; onChange: (k: StructureKind) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as StructureKind)} style={{ width: '100%' }}>
      {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
    </select>
  )
}

/**
 * The fixed stats that apply to a kind: power only for harvesters and factories, storage for harvesters (hopper
 * units) and houses (items), efficiency for factories. Lots are hidden for vendors (they use none).
 */
function StatFields<T extends { kind: StructureKind; lots: number; maintPerHour: number | null; powerPerHour: number | null; storage: number | null; efficiency: number | null }>(
  { v, set, fromDeed }: { v: T; set: (next: T) => void; fromDeed?: boolean }
) {
  return (
    <>
      {v.kind !== 'vendor' && <NumField label={v.kind === 'house' ? 'Lots used (1 to 5)' : 'Lots used'} value={v.lots} step="1" onChange={(n) => set({ ...v, lots: Math.floor(n ?? 0) })} />}
      <NumField label={`Maintenance rate per hour (${v.kind === 'vendor' ? 'Vendor Status' : 'Structure Status, first number'})`} value={v.maintPerHour} onChange={(n) => set({ ...v, maintPerHour: n })} />
      {usesPower(v.kind) && <NumField label="Power consumption per hour (Structure Status)" value={v.powerPerHour} onChange={(n) => set({ ...v, powerPerHour: n })} />}
      {v.kind === 'harvester' && <NumField label={fromDeed ? 'Storage capacity (from the deed)' : 'Storage capacity'} value={v.storage} step="1" onChange={(n) => set({ ...v, storage: n })} />}
      {v.kind === 'house' && <NumField label="Maximum Storage Capacity (items, Structure Status)" value={v.storage} step="1" onChange={(n) => set({ ...v, storage: n })} />}
      {v.kind === 'factory' && <NumField label="Factory production efficiency" value={v.efficiency} onChange={(n) => set({ ...v, efficiency: n })} />}
    </>
  )
}

/** Switching kind: vendors use no lots, and stats that don't apply to the new kind are cleared. */
function withKind<T extends { kind: StructureKind; lots: number; powerPerHour: number | null; storage: number | null; efficiency: number | null }>(v: T, kind: StructureKind): T {
  return {
    ...v, kind,
    lots: kind === 'vendor' ? 0 : v.kind === 'vendor' ? 1 : v.lots,
    powerPerHour: usesPower(kind) ? v.powerPerHour : null,
    storage: kind === 'harvester' || kind === 'house' ? (kind === v.kind ? v.storage : null) : null,
    efficiency: kind === 'factory' ? v.efficiency : null
  }
}

function TypeModal({ type, onClose, onSave, onDelete }: { type: MachineTypeInput; onClose: () => void; onSave: (t: MachineTypeInput) => void; onDelete?: () => void }) {
  const [t, setT] = useState(type)
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>{type.id ? 'Edit saved type' : 'Add saved type'}</h2>
        <label>Name (your choice)</label>
        <input value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} placeholder="My Elite Ore Harvester" autoFocus />
        <label>Kind</label>
        <KindSelect value={t.kind} onChange={(kind) => setT(withKind(t, kind))} />
        <StatFields v={t} set={setT} fromDeed />
        <div className="row" style={{ marginTop: 16, justifyContent: 'space-between' }}>
          <span>{onDelete && <button className="btn danger" onClick={() => confirm('Delete this saved type?\n\nStructures made from it keep their own numbers.') && onDelete()}>Delete</button>}</span>
          <span><button className="btn ghost" onClick={onClose}>Cancel</button>{' '}<button className="btn" disabled={!t.name.trim()} onClick={() => onSave(t)}>Save</button></span>
        </div>
      </div>
    </div>
  )
}

function StructureModal({ structure, types, characters, takenNames, hint, vendorNames, setNames, onClose, onSave, onSaveType, onDelete }: {
  structure: StructureInput; types: MachineType[]; characters: string[]
  /** Existing set names, offered in the Set field. */
  setNames: string[]
  /** Vendor names from sale mails, offered when adding a vendor. */
  vendorNames: string[]
  /** Lower-case names of the other structures (a duplicate name can't be matched from mail). */
  takenNames: Set<string>
  hint?: string
  onClose: () => void; onSave: (s: StructureInput) => void; onSaveType: (t: MachineTypeInput) => void; onDelete?: () => void
}) {
  const [s, setS] = useState(structure)
  const [savedType, setSavedType] = useState(false)
  // Picking a type copies its fixed stats into this structure; they can still be changed here afterwards.
  const pickType = (id: number | null) => {
    const t = types.find((x) => x.id === id)
    if (!t) return setS({ ...s, typeId: null })
    setS({ ...s, typeId: t.id, kind: t.kind, lots: t.lots, maintPerHour: t.maintPerHour, powerPerHour: t.powerPerHour, storage: t.storage, efficiency: t.efficiency, name: s.name || t.name })
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxHeight: '90vh', overflowY: 'auto' }}>
        <h2>{structure.id ? 'Edit structure' : 'Add structure'}</h2>
        <label>Kind</label>
        <KindSelect value={s.kind} onChange={(kind) => setS({ ...withKind(s, kind), typeId: null, state: statesFor(kind).includes(s.state ?? 'running') ? s.state : 'running' })} />
        <label>Saved type</label>
        <select value={s.typeId ?? ''} onChange={(e) => pickType(e.target.value ? Number(e.target.value) : null)} style={{ width: '100%' }}>
          <option value="">None (enter the numbers below)</option>
          {types.filter((t) => t.kind === s.kind).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <label>Name (the same name you give it in game)</label>
        <input value={s.name} list={s.kind === 'vendor' ? 'vendor-names' : undefined} onChange={(e) => setS({ ...s, name: e.target.value })}
          placeholder={s.kind === 'vendor' ? 'Pick a vendor from your sales, or type' : s.kind === 'house' ? 'Research & Development' : 'Ore Elite 1'} />
        {s.kind === 'vendor' && <datalist id="vendor-names">{vendorNames.map((n) => <option key={n} value={n} />)}</datalist>}
        {takenNames.has(s.name.replace(/\s+/g, ' ').trim().toLowerCase()) && (
          <div className="muted" style={{ fontSize: 12, color: 'var(--warn)' }}>Another structure has this name, so mail can't tell them apart. A unique name (in game too) fixes that.</div>
        )}
        <label>Owner (the character holding its lots)</label>
        <input list="structure-characters" value={s.character} onChange={(e) => setS({ ...s, character: e.target.value })} />
        {hint && <div className="muted" style={{ fontSize: 12 }}>{hint}</div>}
        {s.id && <div className="muted" style={{ fontSize: 12 }}>To record a /transferStructure, use Transfer on its row instead (keeps the history).</div>}
        <datalist id="structure-characters">{characters.map((c) => <option key={c} value={c} />)}</datalist>
        <label>Set (optional)</label>
        <input list="structure-sets" value={s.setName ?? ''} placeholder="Such as Mineral set" onChange={(e) => setS({ ...s, setName: e.target.value })} />
        <datalist id="structure-sets">{setNames.map((n) => <option key={n} value={n} />)}</datalist>
        <div className="muted" style={{ fontSize: 12 }}>
          Harvesters that are dropped and packed up together. Pick a set or type a new name; leave empty for none. A set
          with nothing left in it disappears.
        </div>
        <label>Planet</label>
        <input value={s.planet} onChange={(e) => setS({ ...s, planet: e.target.value })} />
        <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
          <span style={{ flex: 1 }}><NumField signed label="Spot x (optional)" value={s.x ?? null} onChange={(v) => setS({ ...s, x: v })} /></span>
          <span style={{ flex: 1 }}><NumField signed label="Spot y (optional)" value={s.y ?? null} onChange={(v) => setS({ ...s, y: v })} /></span>
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          {s.kind === 'vendor'
            ? 'The vendor maintenance mail has no vendor name, only its spot. /loc shows "x z y": enter the first and last numbers, not the middle one (height). Easiest: leave blank and use Link to… on its mail, which saves the exact spot.'
            : 'Structure Status shows "PLANET x z y": enter the first and last numbers, not the middle one (height). Helps match maintenance mails.'}
        </div>
        {!structure.id && statesFor(s.kind).length > 1 && (
          <>
            <label>Starts as</label>
            <select value={s.state ?? 'running'} onChange={(e) => setS({ ...s, state: e.target.value as StructureState })} style={{ width: '100%' }}>
              {statesFor(s.kind).map((st) => <option key={st} value={st}>{stateLabel(s.kind, st)}</option>)}
            </select>
          </>
        )}
        <StatFields v={s} set={setS} />
        <label>Notes</label>
        <input value={s.notes} onChange={(e) => setS({ ...s, notes: e.target.value })} />
        <div className="row" style={{ marginTop: 16, justifyContent: 'space-between' }}>
          <span>
            {onDelete && <button className="btn danger" onClick={() => confirm('Delete this structure and its history?\n\nIf you only picked it up, set it to Packed up instead.') && onDelete()}>Delete</button>}{' '}
            <button className="btn ghost" disabled={!s.name.trim() || savedType} onClick={() => {
              onSaveType({ name: s.name.trim(), kind: s.kind, lots: s.lots, maintPerHour: s.maintPerHour, powerPerHour: s.powerPerHour, storage: s.storage, efficiency: s.efficiency })
              setSavedType(true)
            }}>{savedType ? 'Saved as type' : 'Save as type'}</button>
          </span>
          <span><button className="btn ghost" onClick={onClose}>Cancel</button>{' '}<button className="btn" disabled={!s.name.trim() || !s.character.trim()} onClick={() => onSave(s)}>Save</button></span>
        </div>
      </div>
    </div>
  )
}

/** Short date for history lists. */
const day = (ts: number) => new Date(ts * 1000).toLocaleDateString()

/** Set or switch the resource a harvester extracts. Switching can archive the old resource's item (it despawned). */
function ResourceModal({ structure, onClose, onSave }: {
  structure: Structure; onClose: () => void
  onSave: (res: { name: string; type: string; concentration: number | null }, archiveItemId: number | null) => void
}) {
  const cur = structure.resource
  const [name, setName] = useState(cur?.name ?? '')
  const [type, setType] = useState(cur?.type ?? '')
  const [conc, setConc] = useState<number | null>(cur?.concentration ?? null)
  const [target, setTarget] = useState<{ itemId: number | null; itemName: string } | null>(null)
  const [oldItem, setOldItem] = useState<{ itemId: number | null; itemName: string } | null>(null)
  const [archiveOld, setArchiveOld] = useState(false)
  const [history, setHistory] = useState<HarvesterResource[]>([])
  const switching = !!cur && name.trim() !== '' && name.trim().toLowerCase() !== cur.name.toLowerCase()

  useEffect(() => { api.resourceHistory(structure.id).then(setHistory) }, [structure.id])
  useEffect(() => { if (cur) api.resourceTarget(cur).then(setOldItem) }, [cur])
  useEffect(() => {
    if (!name.trim() || !type.trim()) return setTarget(null)
    api.resourceTarget({ name, type }).then(setTarget)
  }, [name, type])

  // The old resource's concentration does not carry over to a different resource.
  const changeName = (next: string) => {
    setName(next)
    if (cur && next.trim().toLowerCase() !== cur.name.toLowerCase() && conc === cur.concentration) setConc(null)
  }
  // Pasting the Operate panel's line ("Name, a type of Type") fills both boxes.
  const paste = (line: string) => {
    const p = parseOperateResource(line)
    if (p) { changeName(p.name); setType(p.type) }
  }

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxHeight: '90vh', overflowY: 'auto' }}>
        <h2>Resource: {structure.name}</h2>
        <label>Paste the Operate panel line (optional)</label>
        <input placeholder="Name, a type of Type" onChange={(e) => paste(e.target.value)} />
        <label>Resource name</label>
        <input value={name} onChange={(e) => changeName(e.target.value)} autoFocus />
        <label>Resource type</label>
        <input value={type} onChange={(e) => setType(e.target.value)} />
        <NumField label="Concentration % (Operate panel bar)" value={conc} onChange={(v) => setConc(v == null ? null : Math.min(100, v))} />
        {target && (
          <p className="muted" style={{ margin: '10px 0 0' }}>
            What you collect goes to <b>{target.itemName}</b>{target.itemId == null ? ' (a new inventory item)' : ' (already in inventory)'} when you pack up.
          </p>
        )}
        {switching && oldItem?.itemId != null && (
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', textTransform: 'none' }}>
            <input type="checkbox" style={{ width: 'auto' }} checked={archiveOld} onChange={(e) => setArchiveOld(e.target.checked)} />
            {cur!.name} despawned: archive "{oldItem.itemName}"
          </label>
        )}
        {history.length > 0 && (
          <>
            <label>History</label>
            {history.slice(0, 8).map((h) => (
              <div key={h.id} className="muted" style={{ fontSize: 12 }}>
                {h.name} ({h.type}) · {day(h.fromTs)} to {h.toTs ? day(h.toTs) : 'now'}
              </div>
            ))}
          </>
        )}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={!name.trim() || !type.trim()}
            onClick={() => onSave({ name: name.trim(), type: type.trim(), concentration: conc }, switching && archiveOld ? oldItem?.itemId ?? null : null)}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}

/** Empty a hopper: it reads 0% from now. What you can see is saved so the countdowns restart. Nothing goes to inventory. */
function EmptyModal({ structure, onClose, onSave }: { structure: Structure; onClose: () => void; onSave: (r: { surplusMaint: number | null; surplusPower: number | null; extractionRate: number | null }) => void }) {
  const [maint, setMaint] = useState<number | null>(null)
  const [power, setPower] = useState<number | null>(null)
  const [rate, setRate] = useState<number | null>(null)
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Empty hopper: {structure.name}</h2>
        <p className="muted" style={{ margin: 0 }}>
          The hopper goes back to 0% and its countdowns restart. Fill in what you see now so they use the new numbers;
          leave a box empty to keep the last one. You count what you collected once, when you pack up.
        </p>
        <NumField label="Maintenance Pool (Structure Status)" value={maint} onChange={setMaint} />
        {usesPower(structure.kind) && <NumField label="Power Reserves (Structure Status)" value={power} onChange={setPower} />}
        <NumField label="Actual rate, units a minute (Operate panel, while running)" value={rate} onChange={setRate} />
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={() => onSave({ surplusMaint: maint, surplusPower: power, extractionRate: rate })}>Empty hopper</button>
        </div>
      </div>
    </div>
  )
}

/** Pack up one harvester: ask the total it collected this spawn (optional) before its resource ends. */
function PackUpOneModal({ structure, onClose, onSave }: { structure: Structure; onClose: () => void; onSave: (total: number | null) => Promise<void> }) {
  const res = structure.resource!
  const [total, setTotal] = useState<number | null>(null)
  const [target, setTarget] = useState<{ itemId: number | null; itemName: string } | null>(null)
  const [log, setLog] = useState<{ ts: number; resource: string; amount: number }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { api.resourceTarget(res).then(setTarget) }, [res])
  useEffect(() => { api.hopperLog(structure.id).then(setLog) }, [structure.id])
  const save = async () => {
    setBusy(true)
    try { await onSave(total) } catch (e) { setError(ipcMessage(e)); setBusy(false) }
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Pack up: {structure.name}</h2>
        <p className="muted" style={{ margin: 0 }}>
          Its resource {res.name} ends (kept in its Resource history){structure.planet ? `, its planet (${structure.planet}) clears` : ''} and it moves to Deeds.
          The total you collected goes into <b>{target?.itemName ?? '…'}</b>{target && target.itemId == null ? ', a new inventory item' : ''}.
        </p>
        <NumField label="Total collected this spawn (units, optional)" value={total} step="1" onChange={(v) => setTotal(v == null ? null : Math.floor(v))} />
        {log.length > 0 && (
          <>
            <label>Recent totals</label>
            {log.slice(0, 5).map((h, i) => (
              <div key={i} className="muted" style={{ fontSize: 12 }}>{day(h.ts)} · {credits(h.amount)} {h.resource}</div>
            ))}
          </>
        )}
        {error && <div style={{ fontSize: 12, color: 'var(--bad)' }}>{error}</div>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy} onClick={() => void save()}>Pack up</button>
        </div>
      </div>
    </div>
  )
}

function ReadingModal({ structure, onClose, onSave }: { structure: Structure; onClose: () => void; onSave: (r: Omit<StructureReading, 'ts'>) => void }) {
  const [r, setR] = useState<Omit<StructureReading, 'ts'>>({ surplusMaint: null, surplusPower: null, extractionRate: null, hopperPct: null, items: null })
  const empty = [r.surplusMaint, r.surplusPower, r.extractionRate, r.hopperPct, r.items].every((v) => v == null)
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Reading: {structure.name}</h2>
        <p className="muted" style={{ margin: 0 }}>Fill in what you can see now. Leave a box empty if you didn't check it.</p>
        <NumField label={`Maintenance Pool (${structure.kind === 'vendor' ? 'Vendor' : 'Structure'} Status)`} value={r.surplusMaint} onChange={(v) => setR({ ...r, surplusMaint: v })} />
        {usesPower(structure.kind) && <NumField label="Power Reserves (Structure Status)" value={r.surplusPower} onChange={(v) => setR({ ...r, surplusPower: v })} />}
        {structure.kind === 'house' && <NumField label="Number of Items in Building (Structure Status)" value={r.items} step="1" onChange={(v) => setR({ ...r, items: v == null ? null : Math.floor(v) })} />}
        {structure.kind === 'vendor' && <NumField label="Number of Items For Sale (Vendor Status)" value={r.items} step="1" onChange={(v) => setR({ ...r, items: v == null ? null : Math.floor(v) })} />}
        {structure.kind === 'harvester' && (
          <>
            <NumField label="Actual rate, units a minute (Operate panel, while running)" value={r.extractionRate} onChange={(v) => setR({ ...r, extractionRate: v })} />
            <NumField label="Hopper Capacity % (Operate panel)" value={r.hopperPct} onChange={(v) => setR({ ...r, hopperPct: v == null ? null : Math.min(100, v) })} />
          </>
        )}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={empty} onClick={() => onSave(r)}>Save reading</button>
        </div>
      </div>
    </div>
  )
}

/** Rename a set. The main process refuses a name another set has; the message shows here. */
function RenameSetModal({ name, onClose, onSave }: { name: string; onClose: () => void; onSave: (to: string) => Promise<void> }) {
  const [to, setTo] = useState(name)
  const [error, setError] = useState('')
  const save = async () => {
    try { await onSave(to.trim()) } catch (e) {
      setError(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    }
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Rename set</h2>
        <label>Name</label>
        <input autoFocus value={to} onChange={(e) => { setTo(e.target.value); setError('') }} onKeyDown={(e) => { if (e.key === 'Enter' && to.trim()) void save() }} />
        {error && <div style={{ fontSize: 12, color: 'var(--bad)', marginTop: 4 }}>{error}</div>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={!to.trim() || to.trim() === name} onClick={() => void save()}>Save</button>
        </div>
      </div>
    </div>
  )
}

type OldItem = { resource: string; itemId: number; itemName: string }

/** Inventory items of the resources these harvesters extract now (to offer archiving a despawned one), one per resource. */
function useOldItems(members: Structure[]): OldItem[] {
  const [items, setItems] = useState<OldItem[]>([])
  const key = members.map((m) => (m.resource ? m.resource.name.toLowerCase() : '')).join('|')
  useEffect(() => {
    const seen = new Map<string, { name: string; type: string }>()
    for (const m of members) if (m.resource && !seen.has(m.resource.name.toLowerCase())) seen.set(m.resource.name.toLowerCase(), m.resource)
    Promise.all([...seen.values()].map(async (r) => ({ resource: r.name, ...(await api.resourceTarget(r)) })))
      .then((all) => setItems(all.filter((x): x is OldItem => x.itemId != null)))
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return items
}

/** Checkboxes: "Name despawned: archive ..." for each old resource that has an inventory item. */
function ArchiveChoices({ items, chosen, setChosen }: { items: OldItem[]; chosen: Set<number>; setChosen: (s: Set<number>) => void }) {
  return <>
    {items.map((it) => (
      <label key={it.itemId} style={{ display: 'flex', gap: 8, alignItems: 'center', textTransform: 'none' }}>
        <input type="checkbox" style={{ width: 'auto' }} checked={chosen.has(it.itemId)} onChange={(e) => {
          const next = new Set(chosen)
          if (e.target.checked) next.add(it.itemId); else next.delete(it.itemId)
          setChosen(next)
        }} />
        {it.resource} despawned: archive "{it.itemName}"
      </label>
    ))}
  </>
}

const ipcMessage = (e: unknown) => String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/**
 * New spawn for a set: one planet and one resource for every ticked member. All members start ticked; untick the
 * ones that stay packed up (or stay where they are).
 */
function NewSpawnModal({ group, all, planets, onClose, onSave }: {
  group: SetGroup<Structure>; all: Structure[]; planets: string[]; onClose: () => void
  onSave: (input: { planet: string; resource: { name: string; type: string; concentration: number | null } | null; ids: number[] }, archiveItemIds: number[]) => Promise<void>
}) {
  const members = group.members
  const placedPlanets = [...new Set(members.filter((m) => usesLots(m.state) && m.planet.trim()).map((m) => m.planet.trim()))]
  const [planet, setPlanet] = useState(placedPlanets.length === 1 ? placedPlanets[0]! : '')
  const [name, setName] = useState('')
  const [type, setType] = useState('')
  const [conc, setConc] = useState<number | null>(null)
  const [ids, setIds] = useState<Set<number>>(() => new Set(members.map((m) => m.id)))
  const [target, setTarget] = useState<{ itemId: number | null; itemName: string } | null>(null)
  const [archive, setArchive] = useState<Set<number>>(new Set())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const chosen = members.filter((m) => ids.has(m.id))
  const harvesters = chosen.some((m) => m.kind === 'harvester')
  // Offer archiving only the old resources of members that are switching to a different one.
  const oldItems = useOldItems(chosen.filter((m) => m.resource && m.resource.name.toLowerCase() !== name.trim().toLowerCase()))
  const over = [...lotsIfPlaced(all, [...ids])].filter(([, n]) => n > MAX_LOTS)
  const overText = over.map(([c, n]) => `${c} would use ${n} / ${MAX_LOTS} lots.`).join(' ')

  useEffect(() => {
    if (!name.trim() || !type.trim()) return setTarget(null)
    api.resourceTarget({ name, type }).then(setTarget)
  }, [name, type])

  const paste = (line: string) => {
    const p = parseOperateResource(line)
    if (p) { setName(p.name); setType(p.type) }
  }
  const save = async () => {
    if (over.length && !confirm(`${overText}\nThe game allows ${MAX_LOTS}.\n\nPlace them anyway?`)) return
    setBusy(true)
    try {
      await onSave(
        { planet, resource: harvesters ? { name: name.trim(), type: type.trim(), concentration: conc } : null, ids: [...ids] },
        oldItems.filter((it) => archive.has(it.itemId)).map((it) => it.itemId)
      )
    } catch (e) {
      setError(ipcMessage(e))
      setBusy(false)
    }
  }

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxHeight: '90vh', overflowY: 'auto' }}>
        <h2>{members.some((m) => m.kind === 'harvester') ? 'New spawn' : 'Place'}: {group.name}</h2>
        <label>Planet</label>
        <input list="spawn-planets" value={planet} onChange={(e) => setPlanet(e.target.value)} autoFocus />
        <datalist id="spawn-planets">{planets.map((p) => <option key={p} value={p} />)}</datalist>
        {harvesters && <>
          <label>Paste the Operate panel line (optional)</label>
          <input placeholder="Name, a type of Type" onChange={(e) => paste(e.target.value)} />
          <label>Resource name</label>
          <input value={name} onChange={(e) => setName(e.target.value)} />
          <label>Resource type</label>
          <input value={type} onChange={(e) => setType(e.target.value)} />
          <NumField label="Concentration % (optional; change one harvester later with its Resource button)" value={conc} onChange={(v) => setConc(v == null ? null : Math.min(100, v))} />
          {target && (
            <p className="muted" style={{ margin: '10px 0 0' }}>
              What you collect goes to <b>{target.itemName}</b>{target.itemId == null ? ' (a new inventory item)' : ' (already in inventory)'} when you pack up.
            </p>
          )}
        </>}
        <label>Which ones go ({chosen.length} of {members.length})</label>
        <div style={{ maxHeight: 220, overflowY: 'auto' }}>
          {members.map((m) => (
            <label key={m.id} style={{ display: 'flex', gap: 8, alignItems: 'center', textTransform: 'none', margin: '2px 0' }}>
              <input type="checkbox" style={{ width: 'auto' }} checked={ids.has(m.id)} onChange={(e) => {
                const next = new Set(ids)
                if (e.target.checked) next.add(m.id); else next.delete(m.id)
                setIds(next)
              }} />
              <span>
                {m.name}{' '}
                <span className="muted">· {m.character} · {usesLots(m.state) ? `${stateLabel(m.kind, m.state)}${m.planet ? ` on ${m.planet}` : ''}` : 'packed up'}</span>
              </span>
            </label>
          ))}
        </div>
        {over.length > 0 && <div style={{ fontSize: 12, color: 'var(--warn)', marginTop: 4 }}>{overText}</div>}
        <ArchiveChoices items={oldItems} chosen={archive} setChosen={setArchive} />
        <p className="muted" style={{ fontSize: 12 }}>
          Each ticked one is set to Running on this planet{harvesters ? ' with this resource' : ''}. A harvester that had
          another resource ends it (it stays in its Resource history).
        </p>
        {error && <div style={{ fontSize: 12, color: 'var(--bad)' }}>{error}</div>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy || !chosen.length || !planet.trim() || (harvesters && (!name.trim() || !type.trim()))} onClick={() => void save()}>
            Place {chosen.length}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Pack up every placed member of a set, with the option to archive the despawned resource in inventory. */
function PackUpSetModal({ group, onClose, onSave }: { group: SetGroup<Structure>; onClose: () => void; onSave: (archiveItemIds: number[], totals: Record<number, number>) => Promise<void> }) {
  const live = group.members.filter((m) => usesLots(m.state))
  const withRes = live.filter((m) => m.kind === 'harvester' && m.resource)
  const [totals, setTotals] = useState<Record<number, number | null>>({})
  const oldItems = useOldItems(live)
  const [archive, setArchive] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    setBusy(true)
    try {
      const given: Record<number, number> = {}
      for (const [id, v] of Object.entries(totals)) if (v != null && v > 0) given[Number(id)] = v
      await onSave(oldItems.filter((it) => archive.has(it.itemId)).map((it) => it.itemId), given)
    } catch (e) {
      setError(ipcMessage(e))
      setBusy(false)
    }
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Pack up {group.name}</h2>
        <p>
          Packs up all {live.length} placed. Each harvester's resource ends (it stays in its Resource history) and its
          planet clears. They move to Deeds and use no lots.
        </p>
        {withRes.length > 0 && (
          <>
            <label>Total collected this spawn (units, optional; goes to inventory)</label>
            <div style={{ maxHeight: 220, overflow: 'auto' }}>
              {withRes.map((m) => (
                <div key={m.id} className="row" style={{ gap: 8, alignItems: 'center', marginBottom: 4 }}>
                  <span style={{ flex: 1, fontSize: 13 }}>{m.name} <span className="muted">· {m.character}</span></span>
                  <input type="number" step="1" min="0" style={{ width: 110 }} value={totals[m.id] ?? ''}
                    onChange={(e) => setTotals({ ...totals, [m.id]: e.target.value === '' ? null : Math.floor(Number(e.target.value)) })} />
                </div>
              ))}
            </div>
          </>
        )}
        <ArchiveChoices items={oldItems} chosen={archive} setChosen={setArchive} />
        {error && <div style={{ fontSize: 12, color: 'var(--bad)' }}>{error}</div>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy} onClick={() => void save()}>Pack up {live.length}</button>
        </div>
      </div>
    </div>
  )
}

/**
 * Add several structures of one saved type at once (groups plan, Step 4): pick the characters and how many each,
 * and the names are suggested as `{name start} - {code}{n}`, numbered after the ones that already exist.
 */
function AddSeveralModal({ types, all, characters, setNames, planets, onClose, onSave }: {
  types: MachineType[]; all: Structure[]; characters: string[]; setNames: string[]; planets: string[]; onClose: () => void
  onSave: (list: StructureInput[], resource: { name: string; type: string; concentration: number | null } | null) => Promise<void>
}) {
  const usable = types.filter((t) => t.kind !== 'vendor')
  const [typeId, setTypeId] = useState<number | null>(usable[0]?.id ?? null)
  const type = usable.find((t) => t.id === typeId) ?? null
  const [base, setBase] = useState(type?.name ?? '')
  const [setName, setSetName] = useState('')
  const [planet, setPlanet] = useState('')
  const [state, setState] = useState<StructureState>('running')
  const [resName, setResName] = useState('')
  const [resType, setResType] = useState('')
  const [conc, setConc] = useState<number | null>(null)
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [codes, setCodes] = useState<Record<string, string>>(() =>
    Object.fromEntries(characters.map((c) => [c, guessCode(c, all.filter((s) => s.character === c).map((s) => s.name))])))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const pickType = (id: number | null) => {
    const t = usable.find((x) => x.id === id)
    setTypeId(id)
    if (t) setBase(t.name)
    if (t && !statesFor(t.kind).includes(state)) setState('running')
  }
  const paste = (line: string) => {
    const p = parseOperateResource(line)
    if (p) { setResName(p.name); setResType(p.type) }
  }

  // Names for every chosen character, numbered after existing names and the ones earlier in this batch.
  const used = lotsByCharacter(all)
  const taken = all.flatMap((s) => [s.name, ...s.otherNames])
  const plan: { character: string; names: string[]; lotsAfter: number }[] = []
  for (const c of characters) {
    const n = counts[c] ?? 0
    if (n <= 0 || !type) continue
    const names = nextNames(taken, base, codes[c] ?? '', n)
    taken.push(...names)
    plan.push({ character: c, names, lotsAfter: (used.get(c) ?? 0) + (usesLots(state) ? n * type.lots : 0) })
  }
  const total = plan.reduce((n, p) => n + p.names.length, 0)
  const over = plan.filter((p) => p.lotsAfter > MAX_LOTS)
  const overText = over.map((p) => `${p.character} would use ${p.lotsAfter} / ${MAX_LOTS} lots.`).join(' ')
  const harvesterRunning = type?.kind === 'harvester' && usesLots(state)

  const save = async () => {
    if (!type) return
    if (over.length && !confirm(`${overText}\nThe game allows ${MAX_LOTS}.\n\nAdd them anyway?`)) return
    setBusy(true)
    try {
      const list: StructureInput[] = plan.flatMap((p) => p.names.map((name) => ({
        character: p.character, typeId: type.id, name, kind: type.kind, planet: usesLots(state) ? planet.trim() : '', notes: '',
        lots: type.lots, maintPerHour: type.maintPerHour, powerPerHour: type.powerPerHour, storage: type.storage, efficiency: type.efficiency,
        x: null, y: null, setName: setName.trim(), state
      })))
      await onSave(list, harvesterRunning && resName.trim() && resType.trim() ? { name: resName.trim(), type: resType.trim(), concentration: conc } : null)
    } catch (e) {
      setError(ipcMessage(e))
      setBusy(false)
    }
  }

  if (!usable.length) {
    return (
      <div className="modal-back" onClick={onClose}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <h2>Add several</h2>
          <p>Save a type first (Add saved type): its fixed stats are copied into each new structure.</p>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>OK</button></div>
        </div>
      </div>
    )
  }

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxHeight: '90vh', overflowY: 'auto', width: 'min(640px, 94vw)' }}>
        <h2>Add several</h2>
        <label>Saved type</label>
        <select value={typeId ?? ''} onChange={(e) => pickType(e.target.value ? Number(e.target.value) : null)} style={{ width: '100%' }}>
          {usable.map((t) => <option key={t.id} value={t.id}>{t.name} ({KIND_LABEL[t.kind]}, {t.lots} lot{t.lots === 1 ? '' : 's'})</option>)}
        </select>
        <label>Name start (the part before " - code number")</label>
        <input value={base} onChange={(e) => setBase(e.target.value)} />
        <label>Set (optional)</label>
        <input list="several-sets" value={setName} placeholder="Such as Mineral set" onChange={(e) => setSetName(e.target.value)} />
        <datalist id="several-sets">{setNames.map((n) => <option key={n} value={n} />)}</datalist>
        {type && statesFor(type.kind).length > 1 && <>
          <label>Starts as</label>
          <select value={state} onChange={(e) => setState(e.target.value as StructureState)} style={{ width: '100%' }}>
            {statesFor(type.kind).map((st) => <option key={st} value={st}>{stateLabel(type.kind, st)}</option>)}
          </select>
        </>}
        {usesLots(state) && <>
          <label>Planet</label>
          <input list="several-planets" value={planet} onChange={(e) => setPlanet(e.target.value)} />
          <datalist id="several-planets">{planets.map((p) => <option key={p} value={p} />)}</datalist>
        </>}
        {harvesterRunning && <>
          <label>Resource (optional): paste the Operate panel line</label>
          <input placeholder="Name, a type of Type" onChange={(e) => paste(e.target.value)} />
          <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
            <span style={{ flex: 2 }}><label>Resource name</label><input value={resName} onChange={(e) => setResName(e.target.value)} /></span>
            <span style={{ flex: 2 }}><label>Resource type</label><input value={resType} onChange={(e) => setResType(e.target.value)} /></span>
            <span style={{ flex: 1 }}><NumField label="Conc. %" value={conc} onChange={(v) => setConc(v == null ? null : Math.min(100, v))} /></span>
          </div>
        </>}

        <label>How many on each character</label>
        <table>
          <thead><tr><th>Character</th><th>Code</th><th className="num">How many</th><th>Names</th></tr></thead>
          <tbody>
            {characters.map((c) => {
              const p = plan.find((x) => x.character === c)
              return (
                <tr key={c}>
                  <td>{c}<div className="muted" style={{ fontSize: 12 }}>{used.get(c) ?? 0} / {MAX_LOTS} lots now</div></td>
                  <td><input value={codes[c] ?? ''} style={{ width: 70 }} onChange={(e) => setCodes({ ...codes, [c]: e.target.value.replace(/[^A-Za-z]/g, '').slice(0, 6) })} /></td>
                  <td className="num">
                    <input type="number" min={0} max={20} value={counts[c] ?? 0} style={{ width: 64 }}
                      onChange={(e) => setCounts({ ...counts, [c]: Math.max(0, Math.min(20, Math.floor(Number(e.target.value) || 0))) })} />
                  </td>
                  <td style={{ fontSize: 12 }}>
                    {p ? p.names.join(', ') : <span className="muted">none</span>}
                    {p && p.lotsAfter > MAX_LOTS && <div style={{ color: 'var(--warn)' }}>{p.lotsAfter} / {MAX_LOTS} lots</div>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <p className="muted" style={{ fontSize: 12 }}>
          The code is the letters after the dash in your in-game names. Rename them in game to match, so mail finds them.
        </p>
        {over.length > 0 && <div style={{ fontSize: 12, color: 'var(--warn)' }}>{overText}</div>}
        {error && <div style={{ fontSize: 12, color: 'var(--bad)' }}>{error}</div>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy || !type || !total || !base.trim() || (usesLots(state) && !planet.trim())} onClick={() => void save()}>
            Add {total}
          </button>
        </div>
      </div>
    </div>
  )
}

type ReadingRow = Omit<StructureReading, 'ts'>
const NO_READING: ReadingRow = { surplusMaint: null, surplusPower: null, extractionRate: null, hopperPct: null, items: null }

/**
 * A round of readings for a whole set (groups plan, Step 5): one row per placed member. Each box shows the last
 * value as a hint; empty boxes and empty rows are skipped, as with a single reading.
 */
function SetReadingsModal({ group, onClose, onSave }: {
  group: SetGroup<Structure>; onClose: () => void; onSave: (list: { id: number; reading: ReadingRow }[]) => Promise<void>
}) {
  const live = group.members.filter((m) => usesLots(m.state))
  const [rows, setRows] = useState<Record<number, ReadingRow>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const filled = live.filter((m) => Object.values(rows[m.id] ?? NO_READING).some((v) => v != null)).length
  const anyPower = live.some((m) => usesPower(m.kind))
  const anyHarvester = live.some((m) => m.kind === 'harvester')

  const cell = (m: Structure, key: keyof ReadingRow, show: boolean, last: number | null | undefined, max?: number) => {
    if (!show) return <td className="muted">–</td>
    const v = rows[m.id]?.[key] ?? null
    return (
      <td className="num">
        <input type="number" min={0} max={max} step="any" style={{ width: 110 }} value={v ?? ''}
          placeholder={last != null ? credits(last) : ''} aria-label={`${m.name}: ${key}`}
          onChange={(e) => {
            const n = e.target.value === '' ? null : Math.max(0, Number(e.target.value))
            setRows({ ...rows, [m.id]: { ...(rows[m.id] ?? NO_READING), [key]: n == null || max == null ? n : Math.min(max, n) } })
          }} />
      </td>
    )
  }
  const save = async () => {
    setBusy(true)
    try {
      await onSave(live.map((m) => ({ id: m.id, reading: rows[m.id] ?? NO_READING })).filter((x) => Object.values(x.reading).some((v) => v != null)))
    } catch (e) {
      setError(ipcMessage(e))
      setBusy(false)
    }
  }

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxHeight: '90vh', overflowY: 'auto', width: 'min(860px, 96vw)' }}>
        <h2>Readings: {group.name}</h2>
        <p className="muted" style={{ margin: 0 }}>
          Fill in what you can see now; leave the rest empty. Grey numbers are the last reading. Tab moves to the next box.
        </p>
        <table>
          <thead>
            <tr>
              <th>Structure</th>
              <th className="num">Maintenance Pool</th>
              {anyPower && <th className="num">Power Reserves</th>}
              {anyHarvester && <th className="num">Rate a minute</th>}
              {anyHarvester && <th className="num">Hopper %</th>}
            </tr>
          </thead>
          <tbody>
            {live.map((m) => (
              <tr key={m.id}>
                <td>{m.name}<div className="muted" style={{ fontSize: 12 }}>{m.character}</div></td>
                {cell(m, 'surplusMaint', true, m.latest.maint?.value)}
                {anyPower && cell(m, 'surplusPower', usesPower(m.kind), m.latest.power?.value)}
                {anyHarvester && cell(m, 'extractionRate', m.kind === 'harvester', m.latest.rate?.value)}
                {anyHarvester && cell(m, 'hopperPct', m.kind === 'harvester', m.latest.hopper?.value, 100)}
              </tr>
            ))}
          </tbody>
        </table>
        {error && <div style={{ fontSize: 12, color: 'var(--bad)' }}>{error}</div>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy || !filled} onClick={() => void save()}>Save {filled} reading{filled === 1 ? '' : 's'}</button>
        </div>
      </div>
    </div>
  )
}
