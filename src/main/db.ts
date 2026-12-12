import { copyFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { summarizeCustomers, type SaleLine } from '../shared/customers'
import { cleanItemName, itemKey } from '../shared/mailParser'
import { classifyTrend, summarize, unitPrice } from '../shared/priceStats'
import type { CustomerRow, HarvesterResource, InventoryItem, MachineType, MachineTypeInput, ParsedMail, PricePointRow, PriceRow, PriceSeries, SaleRow, Structure, StructureInput, StructureMail, StructureReading } from '../shared/types'
import { archiveFiles, customersCsv, salesCsv, summaryCsv, yearBounds, type YearCount, type YearSummary } from '../shared/yearArchive'
import { matchStructure, resourceItemName, resourceKeyOf, type StructureKind, type StructureState } from '../shared/structures'

/**
 * Bump this whenever the mail parser starts understanding mails it used to skip.
 * 2 = thousands separators: commas and dots in credits and item amounts (2026-11-17).
 */
export const PARSER_VERSION = 4 // 3: structure mails (factory finished, structure maintenance empty, construction complete); 4: spots in maintenance mails

export class Store {
  readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY, character TEXT NOT NULL, mail_id TEXT NOT NULL, ts INTEGER NOT NULL,
        kind TEXT NOT NULL, vendor TEXT, item_name TEXT, item_key TEXT,
        quantity INTEGER NOT NULL DEFAULT 1, price INTEGER NOT NULL DEFAULT 0,
        counterparty TEXT, city TEXT, planet TEXT, item_id INTEGER,
        UNIQUE(character, mail_id));
      CREATE INDEX IF NOT EXISTS ix_events_ts ON events(ts);
      CREATE INDEX IF NOT EXISTS ix_events_kind ON events(kind);
      CREATE INDEX IF NOT EXISTS ix_events_key ON events(item_key);
      CREATE TABLE IF NOT EXISTS items(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
        on_hand INTEGER NOT NULL DEFAULT 0, cost_each INTEGER NOT NULL DEFAULT 0,
        low_threshold INTEGER, notes TEXT NOT NULL DEFAULT '', tracking_since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS aliases(
        alias_key TEXT PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS stock_moves(
        id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        delta INTEGER NOT NULL, reason TEXT NOT NULL, ts INTEGER NOT NULL, event_id INTEGER UNIQUE);
      CREATE TABLE IF NOT EXISTS scanned_files(
        character TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(character, file));
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ignored_names(item_key TEXT PRIMARY KEY, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS machine_types(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, lots INTEGER NOT NULL DEFAULT 0,
        maint_per_hour REAL, power_per_hour REAL, storage INTEGER, efficiency REAL);
      CREATE TABLE IF NOT EXISTS structures(
        id INTEGER PRIMARY KEY, character TEXT NOT NULL,
        type_id INTEGER REFERENCES machine_types(id) ON DELETE SET NULL,
        name TEXT NOT NULL, kind TEXT NOT NULL, planet TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
        lots INTEGER NOT NULL DEFAULT 0, maint_per_hour REAL, power_per_hour REAL, storage INTEGER, efficiency REAL,
        created_ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS structure_states(
        id INTEGER PRIMARY KEY, structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        state TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS structure_readings(
        id INTEGER PRIMARY KEY, structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL, surplus_maint REAL, surplus_power REAL, extraction_rate REAL, hopper_pct REAL);
      CREATE TABLE IF NOT EXISTS harvester_resources(
        id INTEGER PRIMARY KEY, structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        name TEXT NOT NULL, type TEXT NOT NULL, concentration REAL, from_ts INTEGER NOT NULL, to_ts INTEGER);
      CREATE TABLE IF NOT EXISTS hopper_empties(
        id INTEGER PRIMARY KEY, structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL, resource TEXT NOT NULL, amount INTEGER NOT NULL,
        item_id INTEGER REFERENCES items(id) ON DELETE SET NULL);
    `)
    this.migratePowerupUses(path)
    this.addArchivedColumn()
    this.addStructureMailColumns()
    this.addSets()
    this.clearOldPackedUp()
    this.rescanIfParserChanged()
  }

  /**
   * The scanner marks every file it reads as scanned, even mails the parser could not handle. When the parser
   * learns something new (bump PARSER_VERSION), forget what was scanned so those mails are read again. Events
   * are unique per character and mail id, so mails that were already stored are never counted twice.
   */
  private rescanIfParserChanged(): void {
    if (this.getSetting('parserVersion') === String(PARSER_VERSION)) return
    this.transaction(() => {
      this.db.exec('DELETE FROM scanned_files')
      this.setSetting('parserVersion', String(PARSER_VERSION))
    })
  }

  /**
   * Older databases stored a power-up's "uses" (the trailing number) as its quantity.
   * Adds the `uses` column and moves those numbers across, keeping quantity at 1.
   * A copy of the database file is made first, because this rewrites existing rows.
   */
  private migratePowerupUses(path: string): void {
    const cols = this.db.prepare('PRAGMA table_info(events)').all() as { name: string }[]
    const hasUses = cols.some((c) => c.name === 'uses')
    const stale = hasUses
      ? 0
      : (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE LOWER(item_name) LIKE '%powerup%' AND quantity > 1").get() as { n: number }).n
    if (!hasUses) {
      if (stale > 0 && path !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        copyFileSync(path, `${path}.before-uses-fix.bak`)
      }
      this.db.exec('ALTER TABLE events ADD COLUMN uses INTEGER')
    }
    this.transaction(() => {
      this.db.exec("UPDATE events SET uses = quantity, quantity = 1 WHERE LOWER(item_name) LIKE '%powerup%' AND quantity > 1 AND uses IS NULL")
    })
  }

  /**
   * Adds items.archived_at (NULL = active, otherwise when it was archived). Adding an empty column leaves every
   * existing row as it was, so no backup copy is needed for this one.
   */
  private addArchivedColumn(): void {
    const cols = this.db.prepare('PRAGMA table_info(items)').all() as { name: string }[]
    if (!cols.some((c) => c.name === 'archived_at')) this.db.exec('ALTER TABLE items ADD COLUMN archived_at INTEGER')
  }

  /** Structure mails (Step 5): the name in the mail, the lots left (Construction Complete) and the matched structure. */
  private addStructureMailColumns(): void {
    const cols = this.db.prepare('PRAGMA table_info(events)').all() as { name: string }[]
    if (!cols.some((c) => c.name === 'structure')) {
      this.db.exec('ALTER TABLE events ADD COLUMN structure TEXT')
      this.db.exec('ALTER TABLE events ADD COLUMN lots_left INTEGER')
      this.db.exec('ALTER TABLE events ADD COLUMN structure_id INTEGER')
    }
    // Step 6: when the player dismissed a structure notice (NULL = still showing).
    if (!cols.some((c) => c.name === 'dismissed_at')) this.db.exec('ALTER TABLE events ADD COLUMN dismissed_at INTEGER')
    // Step 7: /transferStructure hands a structure (and its lots) to another character. No mail shows it, so it is entered by hand.
    this.db.exec(`CREATE TABLE IF NOT EXISTS structure_owners(
      id INTEGER PRIMARY KEY, structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
      from_char TEXT NOT NULL, to_char TEXT NOT NULL, ts INTEGER NOT NULL)`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS structure_names(
      structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE, name TEXT NOT NULL, PRIMARY KEY(structure_id, name))`)
    // Step 8: spots (maintenance mails give x, y; the vendor mail gives nothing else) and item counts for houses and vendors.
    const add = (table: string, col: string, type: string) => {
      const have = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      if (!have.some((c) => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`)
    }
    add('events', 'x', 'REAL'); add('events', 'y', 'REAL')
    add('structures', 'x', 'REAL'); add('structures', 'y', 'REAL')
    add('structure_readings', 'items', 'INTEGER')
  }

  // ---- settings -----------------------------------------------------------
  getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }
  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  // ---- scanning -----------------------------------------------------------
  knownFiles(character: string): Set<string> {
    const rows = this.db.prepare('SELECT file FROM scanned_files WHERE character=?').all(character) as { file: string }[]
    return new Set(rows.map((r) => r.file))
  }

  private txDepth = 0
  /** Runs fn in one transaction. A transaction inside another just joins the outer one. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn()
    this.db.exec('BEGIN')
    this.txDepth++
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    } finally {
      this.txDepth--
    }
  }

  markScanned(character: string, file: string): void {
    this.db.prepare('INSERT OR IGNORE INTO scanned_files(character,file) VALUES(?,?)').run(character, file)
  }

  /**
   * Stores a parsed mail. For sales that match an inventory item (by name or
   * alias) the stock is reduced, but only for sales made AFTER the item was
   * added: your counts are entered by hand "as of now", so older sales must
   * not subtract from them. Returns what happened so the caller can alert.
   */
  insertEvent(character: string, p: ParsedMail): { inserted: boolean; lowItemId?: number } {
    const key = p.itemName ? itemKey(p.itemName) : null
    const itemId = key ? this.findItemId(key) : null
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO events(character,mail_id,ts,kind,vendor,item_name,item_key,quantity,uses,price,counterparty,city,planet,item_id,structure,lots_left,x,y)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(character, p.mailId, p.timestamp, p.kind, p.vendor ?? null, p.itemName ?? null, key, p.quantity ?? 1, p.uses ?? null, p.price ?? 0,
        p.counterparty ?? null, p.city ?? null, p.planet ?? null, itemId, p.structure ?? null, p.lotsLeft ?? null, p.x ?? null, p.y ?? null)
    if (res.changes === 0) {
      // Mail read again after a parser update: fill in what older versions did not keep (the spot), leaving the rest as it was.
      if (p.x != null) this.db.prepare('UPDATE events SET x=?, y=?, planet=COALESCE(planet, ?) WHERE character=? AND mail_id=? AND x IS NULL').run(p.x, p.y ?? null, p.planet ?? null, character, p.mailId)
      return { inserted: false }
    }
    if (p.structure || p.kind === 'vendor_maint') this.applyStructureMail(Number(res.lastInsertRowid), character, p)
    if (p.kind === 'sale' && itemId !== null) {
      this.applySaleToStock(Number(res.lastInsertRowid), itemId, p.quantity ?? 1, p.timestamp)
      return { inserted: true, lowItemId: itemId }
    }
    return { inserted: true }
  }

  /**
   * Step 5 mail hooks. The mail is matched to one of the app's structures (see `matchStructure`), then:
   * - factory finished: a Running factory becomes Idle at the mail's time
   * - structure maintenance empty: a maintenance reading of 0 at the mail's time
   * - construction complete: nothing changes; the Structures tab offers to add it and compares lots
   * Mails from before the structure was added to the app are listed but change nothing, so re-reading old
   * mail can never rewrite a structure's history.
   */
  private applyStructureMail(eventId: number, character: string, p: ParsedMail): void {
    if (p.kind === 'construction') return
    const kind = p.kind === 'factory_done' ? 'factory' : p.kind === 'vendor_maint' ? 'vendor' : undefined
    const id = matchStructure(this.matchCandidates(), { character, name: p.structure ?? '', planet: p.planet, kind, x: p.x, y: p.y })
    if (id != null) this.applyMailTo(eventId, id)
  }

  /** Structures with their extra mail names, for {@link matchStructure}. */
  private matchCandidates() {
    const list = this.db.prepare(`SELECT s.id, s.character, s.name, s.planet, s.kind, s.x, s.y, t.name AS typeName
                                  FROM structures s LEFT JOIN machine_types t ON t.id = s.type_id`).all() as
      { id: number; character: string; name: string; planet: string; kind: StructureKind; x: number | null; y: number | null; typeName: string | null }[]
    return list.map((s) => ({ ...s, otherNames: this.otherNames(s.id) }))
  }

  /**
   * Tie a structure mail to a structure and do what the mail means: a finished factory that is Running goes Idle,
   * an empty maintenance pool gets a 0 reading. A mail from before the structure was added to the app is history:
   * it is tied but changes nothing, and it is dismissed so it does not raise the banner.
   */
  private applyMailTo(eventId: number, id: number): void {
    const e = this.db.prepare('SELECT kind, ts FROM events WHERE id=?').get(eventId) as { kind: string; ts: number } | undefined
    const s = this.db.prepare('SELECT created_ts FROM structures WHERE id=?').get(id) as { created_ts: number } | undefined
    if (!e || !s) return
    this.db.prepare('UPDATE events SET structure_id=? WHERE id=?').run(id, eventId)
    if (e.ts < s.created_ts) {
      this.db.prepare('UPDATE events SET dismissed_at=COALESCE(dismissed_at, ?) WHERE id=?').run(Math.floor(Date.now() / 1000), eventId)
      return
    }
    if (e.kind === 'factory_done') {
      const cur = this.db.prepare('SELECT state, ts FROM structure_states WHERE structure_id=? ORDER BY ts DESC, id DESC LIMIT 1').get(id) as
        { state: StructureState; ts: number } | undefined
      if (cur?.state === 'running' && cur.ts <= e.ts) this.setStructureState(id, 'idle', e.ts)
    } else if (e.kind === 'structure_maint' || e.kind === 'vendor_maint') {
      this.addReading(id, { surplusMaint: 0, surplusPower: null, extractionRate: null, hopperPct: null, items: null }, e.ts)
    }
  }

  /**
   * The player says which structure an unmatched mail is about. The mail is applied, and its name is saved as
   * another name for that structure, so later mails with that name match on their own (also covers a rename in
   * game, which sends no mail).
   */
  linkMail(eventId: number, structureId: number): void {
    const e = this.db.prepare('SELECT kind, structure, x, y FROM events WHERE id=?').get(eventId) as
      { kind: string; structure: string | null; x: number | null; y: number | null } | undefined
    if (!e || (!e.structure && e.kind !== 'vendor_maint')) return
    this.transaction(() => {
      this.applyMailTo(eventId, structureId)
      const s = this.db.prepare('SELECT name FROM structures WHERE id=?').get(structureId) as { name: string } | undefined
      if (!s) return
      // The spot identifies it best (and is all a vendor mail has). Linking is the player saying "this mail is that structure",
      // and the game's numbers are exact, so they replace a typed spot (easy to get wrong: /loc shows x z y).
      if (e.x != null) this.db.prepare('UPDATE structures SET x=?, y=? WHERE id=?').run(e.x, e.y, structureId)
      // Vendor mails carry a placeholder, not a name: saving it would tie every later vendor mail to this vendor.
      if (e.structure && e.kind !== 'vendor_maint' && itemKey(s.name) !== itemKey(e.structure)) {
        this.db.prepare('INSERT OR IGNORE INTO structure_names(structure_id, name) VALUES(?,?)').run(structureId, e.structure.replace(/\s+/g, ' ').trim())
      }
    })
  }

  /** Extra names (from linked mails) that a structure also matches. */
  otherNames(structureId: number): string[] {
    return (this.db.prepare('SELECT name FROM structure_names WHERE structure_id=? ORDER BY name COLLATE NOCASE').all(structureId) as { name: string }[]).map((r) => r.name)
  }

  /** Undo a wrong link: the structure stops matching this name. Mails already tied to it stay tied. */
  removeStructureName(structureId: number, name: string): void {
    this.db.prepare('DELETE FROM structure_names WHERE structure_id=? AND name=?').run(structureId, name)
  }

  /**
   * Record a /transferStructure: the structure (and its lots) now belongs to `to`. Kept as history so the
   * Construction Complete lots check can tell when a character's count changed. Transferring to the current owner does nothing.
   */
  transferStructure(id: number, to: string, ts = Math.floor(Date.now() / 1000)): void {
    const owner = to.trim()
    const s = this.db.prepare('SELECT character FROM structures WHERE id=?').get(id) as { character: string } | undefined
    if (!s || !owner || s.character.toLowerCase() === owner.toLowerCase()) return
    this.transaction(() => {
      this.db.prepare('INSERT INTO structure_owners(structure_id, from_char, to_char, ts) VALUES(?,?,?,?)').run(id, s.character, owner, ts)
      this.db.prepare('UPDATE structures SET character=? WHERE id=?').run(owner, id)
    })
  }

  /** Transfers of one structure, oldest first. */
  transfers(id: number): { from: string; to: string; ts: number }[] {
    return this.db.prepare('SELECT from_char AS "from", to_char AS "to", ts FROM structure_owners WHERE structure_id=? ORDER BY ts, id').all(id) as never
  }

  /** Vendor names seen in sale mails ("Vendor: <name> has sold"), to pick from when adding a vendor. */
  vendorNames(): string[] {
    return (this.db.prepare(`SELECT DISTINCT vendor FROM events WHERE kind='sale' AND vendor IS NOT NULL ORDER BY vendor COLLATE NOCASE`).all() as { vendor: string }[])
      .map((r) => r.vendor)
  }

  /** Hide a structure mail from the banner (it stays in the mail list, greyed). */
  dismissMail(eventId: number): void {
    this.db.prepare('UPDATE events SET dismissed_at=COALESCE(dismissed_at, ?) WHERE id=?').run(Math.floor(Date.now() / 1000), eventId)
  }

  /** Structure mails from the last `days` days, newest first. */
  structureMails(days = 14): StructureMail[] {
    const since = Math.floor(Date.now() / 1000) - days * 86400
    const rows = this.db.prepare(`SELECT id, character, ts, kind, structure, planet, lots_left, structure_id, dismissed_at FROM events
                                  WHERE kind IN ('factory_done','structure_maint','construction','vendor_maint') AND ts >= ? ORDER BY ts DESC LIMIT 50`)
      .all(since) as Record<string, unknown>[]
    return rows.map((r) => ({
      id: r.id as number, character: r.character as string, ts: r.ts as number, kind: r.kind as StructureMail['kind'],
      name: (r.structure as string | null) ?? (r.kind === 'vendor_maint' ? 'A vendor' : ''), planet: (r.planet as string | null) ?? null, lotsLeft: num(r.lots_left), structureId: num(r.structure_id),
      dismissed: r.dismissed_at != null
    }))
  }

  private applySaleToStock(eventId: number, itemId: number, qty: number, ts: number): void {
    const item = this.db.prepare('SELECT tracking_since FROM items WHERE id=?').get(itemId) as { tracking_since: number } | undefined
    if (!item || ts <= item.tracking_since) return
    const r = this.db.prepare('INSERT OR IGNORE INTO stock_moves(item_id,delta,reason,ts,event_id) VALUES(?,?,?,?,?)').run(itemId, -qty, 'sale', ts, eventId)
    if (r.changes) this.db.prepare('UPDATE items SET on_hand = MAX(0, on_hand - ?) WHERE id=?').run(qty, itemId)
  }

  private findItemId(key: string): number | null {
    const direct = this.db.prepare('SELECT id FROM items WHERE key=?').get(key) as { id: number } | undefined
    if (direct) return direct.id
    const alias = this.db.prepare('SELECT item_id FROM aliases WHERE alias_key=?').get(key) as { item_id: number } | undefined
    return alias?.item_id ?? null
  }

  // ---- inventory ----------------------------------------------------------
  listItems(): InventoryItem[] {
    const rows = this.db.prepare('SELECT * FROM items ORDER BY name COLLATE NOCASE').all() as Record<string, unknown>[]
    return rows.map(toItem)
  }

  getItem(id: number): InventoryItem | null {
    const r = this.db.prepare('SELECT * FROM items WHERE id=?').get(id) as Record<string, unknown> | undefined
    return r ? toItem(r) : null
  }

  saveItem(i: { id?: number; name: string; onHand: number; costEach: number; lowThreshold: number | null; notes: string }): number {
    const key = itemKey(i.name)
    const now = Math.floor(Date.now() / 1000)
    if (i.id) {
      const before = this.getItem(i.id)
      this.db.prepare('UPDATE items SET name=?, key=?, on_hand=?, cost_each=?, low_threshold=?, notes=? WHERE id=?')
        .run(i.name.trim(), key, i.onHand, i.costEach, i.lowThreshold, i.notes, i.id)
      if (before && i.onHand > before.onHand) this.setArchived(i.id, false) // got stock back: selling it again
      return i.id
    }
    const r = this.db.prepare('INSERT INTO items(name,key,on_hand,cost_each,low_threshold,notes,tracking_since) VALUES(?,?,?,?,?,?,?)')
      .run(i.name.trim(), key, i.onHand, i.costEach, i.lowThreshold, i.notes, now)
    const id = Number(r.lastInsertRowid)
    // Link any past sales of this name so profit/cost reports include them.
    // They are older than tracking_since, so they do not touch the new stock count.
    this.db.prepare('UPDATE events SET item_id=? WHERE item_key=? AND item_id IS NULL').run(id, key)
    return id
  }

  deleteItem(id: number): void {
    this.db.prepare('UPDATE events SET item_id=NULL WHERE item_id=?').run(id)
    this.db.prepare('DELETE FROM items WHERE id=?').run(id)
  }

  /** Manual stock change (restock, correction, loss). Positive adds, negative removes. */
  adjustStock(id: number, delta: number, reason: string): void {
    this.db.prepare('UPDATE items SET on_hand = MAX(0, on_hand + ?) WHERE id=?').run(delta, id)
    this.db.prepare('INSERT INTO stock_moves(item_id,delta,reason,ts) VALUES(?,?,?,?)').run(id, delta, reason, Math.floor(Date.now() / 1000))
    if (delta > 0) this.setArchived(id, false) // restocking an archived item means it is being sold again
  }

  /**
   * Archive an item that will not be stocked again (for example a resource that despawned), or bring it back.
   * An archived item keeps its sales and links; it just stops counting for restock warnings and inventory value.
   */
  setArchived(id: number, archived: boolean): void {
    if (archived) this.db.prepare('UPDATE items SET archived_at = ? WHERE id=? AND archived_at IS NULL').run(Math.floor(Date.now() / 1000), id)
    else this.db.prepare('UPDATE items SET archived_at = NULL WHERE id=?').run(id)
  }

  /** Sale names that matched nothing in inventory and were not ignored, most frequent first. */
  unmatched(): { key: string; name: string; sales: number; units: number }[] {
    return this.db
      .prepare(`SELECT item_key AS key, MIN(item_name) AS name, COUNT(*) AS sales, SUM(quantity) AS units
                FROM events WHERE kind='sale' AND item_id IS NULL AND item_key IS NOT NULL
                  AND item_key NOT IN (SELECT item_key FROM ignored_names)
                GROUP BY item_key ORDER BY sales DESC LIMIT 300`)
      .all() as never
  }

  // ---- structures (harvesters and factories) ------------------------------
  listMachineTypes(): MachineType[] {
    const rows = this.db.prepare('SELECT * FROM machine_types ORDER BY name COLLATE NOCASE').all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: r.id as number, name: r.name as string, kind: r.kind as StructureKind, lots: r.lots as number,
      maintPerHour: num(r.maint_per_hour), powerPerHour: num(r.power_per_hour), storage: num(r.storage), efficiency: num(r.efficiency)
    }))
  }

  saveMachineType(t: MachineTypeInput): number {
    const vals = [t.name.trim(), t.kind, t.lots, t.maintPerHour, t.powerPerHour, t.storage, t.efficiency] as const
    if (t.id) {
      this.db.prepare('UPDATE machine_types SET name=?, kind=?, lots=?, maint_per_hour=?, power_per_hour=?, storage=?, efficiency=? WHERE id=?').run(...vals, t.id)
      return t.id
    }
    return Number(this.db.prepare('INSERT INTO machine_types(name,kind,lots,maint_per_hour,power_per_hour,storage,efficiency) VALUES(?,?,?,?,?,?,?)').run(...vals).lastInsertRowid)
  }

  /** Structures made from this type keep their own copied stats; they just lose the link to the type. */
  deleteMachineType(id: number): void {
    this.db.prepare('DELETE FROM machine_types WHERE id=?').run(id)
  }

  listStructures(): Structure[] {
    const rows = this.db
      .prepare(`SELECT s.*, t.name AS type_name, ss.name AS set_name,
                  (SELECT state FROM structure_states WHERE structure_id = s.id ORDER BY ts DESC, id DESC LIMIT 1) AS state,
                  (SELECT ts FROM structure_states WHERE structure_id = s.id ORDER BY ts DESC, id DESC LIMIT 1) AS state_since
                FROM structures s LEFT JOIN machine_types t ON t.id = s.type_id LEFT JOIN structure_sets ss ON ss.id = s.set_id
                ORDER BY s.character COLLATE NOCASE, s.name COLLATE NOCASE`)
      .all() as Record<string, unknown>[]
    const lastReading = this.db.prepare('SELECT * FROM structure_readings WHERE structure_id=? ORDER BY ts DESC, id DESC LIMIT 1')
    return rows.map((r) => {
      const rd = lastReading.get(r.id as number) as Record<string, unknown> | undefined
      return {
        id: r.id as number, character: r.character as string, typeId: num(r.type_id), typeName: (r.type_name as string | null) ?? null,
        name: r.name as string, kind: r.kind as StructureKind, planet: r.planet as string, notes: r.notes as string, lots: r.lots as number,
        maintPerHour: num(r.maint_per_hour), powerPerHour: num(r.power_per_hour), storage: num(r.storage), efficiency: num(r.efficiency),
        x: num(r.x), y: num(r.y),
        setId: num(r.set_id), setName: (r.set_name as string | null) ?? null,
        state: ((r.state as StructureState | null) ?? 'packed'), stateSince: (r.state_since as number | null) ?? (r.created_ts as number),
        lastReading: rd
          ? { ts: rd.ts as number, surplusMaint: num(rd.surplus_maint), surplusPower: num(rd.surplus_power), extractionRate: num(rd.extraction_rate), hopperPct: num(rd.hopper_pct), items: num(rd.items) }
          : null,
        resource: r.kind === 'harvester' ? this.currentResource(r.id as number) : null,
        otherNames: this.otherNames(r.id as number),
        transfers: this.transfers(r.id as number),
        history: this.structureStates(r.id as number),
        latest: {
          maint: this.latestValue(r.id as number, 'surplus_maint'),
          power: this.latestValue(r.id as number, 'surplus_power'),
          rate: this.latestValue(r.id as number, 'extraction_rate'),
          hopper: this.latestValue(r.id as number, 'hopper_pct'),
          items: this.latestValue(r.id as number, 'items')
        }
      }
    })
  }

  /** Newest non-empty value of one reading column, with when it was read. */
  private latestValue(id: number, column: 'surplus_maint' | 'surplus_power' | 'extraction_rate' | 'hopper_pct' | 'items'): { value: number; ts: number } | null {
    // The hopper is emptied to pack up and the rate depends on the next spawn, so those two only count from the
    // latest pack-up on. Maintenance and power stay with the deed (owner, 2026-11-26), so they always count.
    const since = column === 'hopper_pct' || column === 'extraction_rate'
      ? (this.db.prepare("SELECT MAX(ts) AS ts FROM structure_states WHERE structure_id=? AND state='packed'").get(id) as { ts: number | null }).ts ?? 0
      : 0
    const r = this.db.prepare(`SELECT ${column} AS value, ts FROM structure_readings WHERE structure_id=? AND ${column} IS NOT NULL AND ts>=? ORDER BY ts DESC, id DESC LIMIT 1`)
      .get(id, since) as { value: number; ts: number } | undefined
    return r ? { value: Number(r.value), ts: r.ts } : null
  }

  /** Create or edit a structure. A new one starts in `s.state` (default Running). */
  saveStructure(s: StructureInput): number {
    return this.transaction(() => {
      const id = this.saveStructureRow(s)
      // An old client that sends no setName leaves the set alone.
      if (s.setName !== undefined) this.db.prepare('UPDATE structures SET set_id=? WHERE id=?').run(this.setIdFor(s.setName), id)
      this.dropEmptySets()
      return id
    })
  }

  private saveStructureRow(s: StructureInput): number {
    const vals = [s.character.trim(), s.typeId, s.name.trim(), s.kind, s.planet.trim(), s.notes, s.lots, s.maintPerHour, s.powerPerHour, s.storage, s.efficiency, s.x ?? null, s.y ?? null] as const
    if (s.id) {
      this.db.prepare(`UPDATE structures SET character=?, type_id=?, name=?, kind=?, planet=?, notes=?, lots=?, maint_per_hour=?, power_per_hour=?,
                       storage=?, efficiency=?, x=?, y=? WHERE id=?`).run(...vals, s.id)
      return s.id
    }
    const now = Math.floor(Date.now() / 1000)
    return this.transaction(() => {
      const id = Number(this.db.prepare(`INSERT INTO structures(character,type_id,name,kind,planet,notes,lots,maint_per_hour,power_per_hour,storage,efficiency,x,y,created_ts)
                                         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...vals, now).lastInsertRowid)
      this.db.prepare('INSERT INTO structure_states(structure_id,state,ts) VALUES(?,?,?)').run(id, s.state ?? 'running', now)
      return id
    })
  }

  /**
   * Add several structures in one go (groups plan, Step 4). With a resource, each running harvester starts it.
   * All or nothing: if one fails, none is added.
   */
  saveStructures(list: StructureInput[], resource: { name: string; type: string; concentration: number | null } | null = null): number[] {
    const res = resource && resource.name.trim() && resource.type.trim() ? resource : null
    return this.transaction(() => list.map((s) => {
      const id = this.saveStructure({ ...s, id: undefined })
      if (res && s.kind === 'harvester' && (s.state ?? 'running') !== 'packed') this.setHarvesterResource(id, res)
      return id
    }))
  }

  deleteStructure(id: number): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM structures WHERE id=?').run(id)
      this.dropEmptySets()
    })
  }

  /** Record a state change with the time it happened. Saving the state it is already in does nothing. */
  setStructureState(id: number, state: StructureState, ts = Math.floor(Date.now() / 1000)): void {
    const cur = this.db.prepare('SELECT state FROM structure_states WHERE structure_id=? ORDER BY ts DESC, id DESC LIMIT 1').get(id) as { state: string } | undefined
    if (cur?.state === state) return
    this.transaction(() => {
      this.db.prepare('INSERT INTO structure_states(structure_id,state,ts) VALUES(?,?,?)').run(id, state, ts)
      if (state === 'packed') this.clearPackedUp(id, ts)
    })
  }

  /**
   * A packed-up structure is a deed: it sits on no planet and extracts nothing (owner, 2026-11-30). Its resource
   * ends at the pack-up time (the row stays in the resource history) and its planet is cleared.
   */
  private clearPackedUp(id: number, ts: number): void {
    this.db.prepare('UPDATE harvester_resources SET to_ts=? WHERE structure_id=? AND to_ts IS NULL').run(ts, id)
    this.db.prepare("UPDATE structures SET planet='' WHERE id=?").run(id)
  }

  /** Sets of structures that move together (structures groups plan, Step 2). */
  private addSets(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS structure_sets(
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_ts INTEGER NOT NULL)`)
    const have = this.db.prepare('PRAGMA table_info(structures)').all() as { name: string }[]
    if (!have.some((c) => c.name === 'set_id')) {
      this.db.exec('ALTER TABLE structures ADD COLUMN set_id INTEGER REFERENCES structure_sets(id) ON DELETE SET NULL')
    }
  }

  /** The id of the set with this name (any case), made if new. Empty name: null (no set). */
  private setIdFor(name: string | null | undefined): number | null {
    const n = (name ?? '').trim()
    if (!n) return null
    const r = this.db.prepare('SELECT id FROM structure_sets WHERE name=?').get(n) as { id: number } | undefined
    if (r) return r.id
    return Number(this.db.prepare('INSERT INTO structure_sets(name,created_ts) VALUES(?,?)').run(n, Math.floor(Date.now() / 1000)).lastInsertRowid)
  }

  /** A set with no structures left is gone: sets are only a label shared by their members. */
  private dropEmptySets(): void {
    this.db.exec('DELETE FROM structure_sets WHERE id NOT IN (SELECT set_id FROM structures WHERE set_id IS NOT NULL)')
  }

  /** Rename a set. Refuses a name another set already has (pick that set on each structure instead). */
  renameSet(id: number, name: string): void {
    const n = name.trim()
    if (!n) throw new Error('A set needs a name.')
    const other = this.db.prepare('SELECT id FROM structure_sets WHERE name=? AND id<>?').get(n, id)
    if (other) throw new Error(`There is already a set named "${n}".`)
    this.db.prepare('UPDATE structure_sets SET name=? WHERE id=?').run(n, id)
  }

  /**
   * New spawn (groups plan, Step 3): place the chosen members of a set on one planet and, for harvesters, one
   * resource. Each one is set to Running, gets the planet, and starts the resource (ending the one it had, so every
   * harvester keeps its own history). Ids that are not in the set are ignored.
   */
  newSpawn(setId: number, input: { planet: string; resource: { name: string; type: string; concentration: number | null } | null; ids: number[] },
    ts = Math.floor(Date.now() / 1000)): number {
    const members = this.db.prepare('SELECT id, kind FROM structures WHERE set_id=?').all(setId) as { id: number; kind: string }[]
    const chosen = members.filter((m) => input.ids.includes(m.id))
    const res = input.resource && input.resource.name.trim() && input.resource.type.trim() ? input.resource : null
    if (chosen.some((m) => m.kind === 'harvester') && !res) throw new Error('A harvester needs the resource name and type.')
    this.transaction(() => {
      for (const m of chosen) {
        this.setStructureState(m.id, 'running', ts) // first: packing up clears the planet, placing does not
        this.db.prepare('UPDATE structures SET planet=? WHERE id=?').run(input.planet.trim(), m.id)
        if (m.kind === 'harvester') this.setHarvesterResource(m.id, res!, ts)
      }
    })
    return chosen.length
  }

  /** Pack up every placed member of a set at once (each one ends its resource and clears its planet). Returns how many. */
  packUpSet(setId: number, totals: Record<number, number> = {}, ts = Math.floor(Date.now() / 1000)): number {
    const ids = (this.db.prepare('SELECT id FROM structures WHERE set_id=?').all(setId) as { id: number }[]).map((r) => r.id)
    let n = 0
    this.transaction(() => {
      for (const id of ids) {
        const cur = this.db.prepare('SELECT state FROM structure_states WHERE structure_id=? ORDER BY ts DESC, id DESC LIMIT 1').get(id) as { state: string } | undefined
        if (cur?.state === 'packed') continue
        const total = totals[id]
        if (total && total > 0) this.collectHarvest(id, total, ts) // before packing: it ends the resource
        this.setStructureState(id, 'packed', ts)
        n++
      }
    })
    return n
  }

  /** Once: structures packed up before 0.1.14 still show their last planet and resource. Clear them as of their pack-up time. */
  private clearOldPackedUp(): void {
    if (this.getSetting('packedCleared') === '1') return
    const rows = this.db.prepare(`
      SELECT s.structure_id AS id, s.state, s.ts FROM structure_states s
      WHERE s.id = (SELECT id FROM structure_states WHERE structure_id=s.structure_id ORDER BY ts DESC, id DESC LIMIT 1)`).all() as { id: number; state: string; ts: number }[]
    this.transaction(() => {
      for (const r of rows) if (r.state === 'packed') this.clearPackedUp(r.id, r.ts)
      this.setSetting('packedCleared', '1')
    })
  }

  /** State history, oldest first (used by the countdowns in a later step). */
  structureStates(id: number): { state: StructureState; ts: number }[] {
    return this.db.prepare('SELECT state, ts FROM structure_states WHERE structure_id=? ORDER BY ts, id').all(id) as never
  }

  /**
   * A round of check-ins in one go (groups plan, Step 5), all with the same time. Empty ones are skipped, as with a
   * single reading. Returns how many were saved.
   */
  addReadings(list: { id: number; reading: Omit<StructureReading, 'ts' | 'items'> & { items?: number | null } }[], ts = Math.floor(Date.now() / 1000)): number {
    let n = 0
    this.transaction(() => {
      for (const { id, reading: r } of list) {
        if ([r.surplusMaint, r.surplusPower, r.extractionRate, r.hopperPct, r.items].every((v) => v == null)) continue
        this.addReading(id, r, ts)
        n++
      }
    })
    return n
  }

  /** Save one check-in. Every field is optional; a reading with nothing in it is not saved. */
  addReading(id: number, r: Omit<StructureReading, 'ts' | 'items'> & { items?: number | null }, ts = Math.floor(Date.now() / 1000)): void {
    if ([r.surplusMaint, r.surplusPower, r.extractionRate, r.hopperPct, r.items].every((v) => v == null)) return
    this.db.prepare('INSERT INTO structure_readings(structure_id,ts,surplus_maint,surplus_power,extraction_rate,hopper_pct,items) VALUES(?,?,?,?,?,?,?)')
      .run(id, ts, r.surplusMaint, r.surplusPower, r.extractionRate, r.hopperPct, r.items ?? null)
    // A pool with credits in it again means the "maintenance pool empty" notices up to now are dealt with.
    if (r.surplusMaint != null && r.surplusMaint > 0) {
      this.db.prepare(`UPDATE events SET dismissed_at=? WHERE kind IN ('structure_maint','vendor_maint') AND structure_id=? AND dismissed_at IS NULL AND ts <= ?`)
        .run(Math.floor(Date.now() / 1000), id, ts)
    }
  }

  // ---- harvester resources and hoppers -------------------------------------
  /** The resource a harvester is extracting now, or null. */
  currentResource(structureId: number): HarvesterResource | null {
    const r = this.db.prepare('SELECT * FROM harvester_resources WHERE structure_id=? AND to_ts IS NULL ORDER BY from_ts DESC, id DESC LIMIT 1')
      .get(structureId) as Record<string, unknown> | undefined
    return r ? toResource(r) : null
  }

  /** Every resource period of a harvester, newest first. */
  resourceHistory(structureId: number): HarvesterResource[] {
    return (this.db.prepare('SELECT * FROM harvester_resources WHERE structure_id=? ORDER BY from_ts DESC, id DESC').all(structureId) as Record<string, unknown>[])
      .map(toResource)
  }

  /**
   * Switch a harvester to a resource: the open period is closed and a new one starts. Setting the resource it is
   * already on (same name) only updates the type and concentration.
   */
  setHarvesterResource(structureId: number, res: { name: string; type: string; concentration: number | null }, ts = Math.floor(Date.now() / 1000)): void {
    const name = res.name.trim()
    const cur = this.currentResource(structureId)
    this.transaction(() => {
      if (cur && cur.name.toLowerCase() === name.toLowerCase()) {
        this.db.prepare('UPDATE harvester_resources SET type=?, concentration=? WHERE id=?').run(res.type.trim(), res.concentration, cur.id)
        return
      }
      if (cur) this.db.prepare('UPDATE harvester_resources SET to_ts=? WHERE id=?').run(ts, cur.id)
      this.db.prepare('INSERT INTO harvester_resources(structure_id,name,type,concentration,from_ts) VALUES(?,?,?,?,?)')
        .run(structureId, name, res.type.trim(), res.concentration, ts)
    })
  }

  /**
   * Where a harvested resource goes in inventory. Matching uses the resource's own name (unique in game), because
   * the type part differs between the Operate panel and vendor sale mails:
   * 1. an inventory item whose name ends in `(Name)`;
   * 2. otherwise a new item named like the resource's past sale mails, so those sales match it;
   * 3. otherwise a new item named `Type (Name)`.
   */
  resourceTarget(res: { name: string; type: string }): { itemId: number | null; itemName: string } {
    const key = res.name.trim().toLowerCase()
    const item = this.listItems().find((i) => resourceKeyOf(i.name) === key)
    if (item) return { itemId: item.id, itemName: item.name }
    const sold = this.db.prepare("SELECT item_name FROM events WHERE kind='sale' AND item_key LIKE ? ORDER BY ts DESC LIMIT 1")
      .get(`% (${key})`) as { item_name: string } | undefined
    return { itemId: null, itemName: sold ? cleanItemName(sold.item_name) : resourceItemName(res.type, res.name) }
  }

  /**
   * Empty a harvester's hopper (owner, 2026-12-12): nothing goes to inventory. The hopper reads 0% from now, and
   * whatever the player can see (pools, rate) is saved with it, so every countdown restarts from the new numbers.
   * The units are counted once, at pack up (`collectHarvest`).
   */
  emptyHopper(structureId: number, r: { surplusMaint: number | null; surplusPower: number | null; extractionRate: number | null },
    ts = Math.floor(Date.now() / 1000)): void {
    this.addReading(structureId, { surplusMaint: r.surplusMaint, surplusPower: r.surplusPower, extractionRate: r.extractionRate, hopperPct: 0 }, ts)
  }

  /**
   * The total a harvester collected over a spawn: `amount` units of its current resource go into inventory as a
   * "harvest" stock move (creating the item if needed; an archived item comes back, like any restock). Done at pack
   * up, before the resource ends. Returns the item used.
   */
  collectHarvest(structureId: number, amount: number, ts = Math.floor(Date.now() / 1000)): { itemId: number; itemName: string; created: boolean } {
    const res = this.currentResource(structureId)
    if (!res) throw new Error('Set the resource this harvester is extracting first.')
    const units = Math.floor(amount)
    if (!(units > 0)) throw new Error('Enter how many units you collected.')
    return this.transaction(() => {
      const target = this.resourceTarget(res)
      const created = target.itemId == null
      const itemId = target.itemId ?? this.saveItem({ name: target.itemName, onHand: 0, costEach: 0, lowThreshold: null, notes: 'Harvested' })
      this.adjustStock(itemId, units, 'harvest')
      this.db.prepare('INSERT INTO hopper_empties(structure_id,ts,resource,amount,item_id) VALUES(?,?,?,?,?)').run(structureId, ts, res.name, units, itemId)
      return { itemId, itemName: target.itemName, created }
    })
  }

  /** Pack up one structure; for a harvester, `collected` (if given) is its total for the spawn and goes to inventory first. */
  packUp(id: number, collected?: number | null, ts = Math.floor(Date.now() / 1000)): { itemName: string; created: boolean } | null {
    return this.transaction(() => {
      const got = collected && collected > 0 ? this.collectHarvest(id, collected, ts) : null
      this.setStructureState(id, 'packed', ts)
      return got ? { itemName: got.itemName, created: got.created } : null
    })
  }

  /** Hopper empties of one harvester, newest first. */
  hopperLog(structureId: number): { ts: number; resource: string; amount: number }[] {
    return this.db.prepare('SELECT ts, resource, amount FROM hopper_empties WHERE structure_id=? ORDER BY ts DESC, id DESC').all(structureId) as never
  }

  /** Hide a sale name from "Sales not matched" (a name the player will never stock). */
  ignoreName(key: string): void {
    this.db.prepare('INSERT OR IGNORE INTO ignored_names(item_key, ts) VALUES(?, ?)').run(key, Math.floor(Date.now() / 1000))
  }

  unignoreName(key: string): void {
    this.db.prepare('DELETE FROM ignored_names WHERE item_key=?').run(key)
  }

  /** Ignored sale names with how often each sold, so they can be brought back. */
  ignoredNames(): { key: string; name: string; sales: number }[] {
    return this.db
      .prepare(`SELECT g.item_key AS key,
                       COALESCE((SELECT MIN(item_name) FROM events WHERE item_key = g.item_key), g.item_key) AS name,
                       (SELECT COUNT(*) FROM events WHERE item_key = g.item_key AND kind = 'sale') AS sales
                FROM ignored_names g ORDER BY name COLLATE NOCASE`)
      .all() as never
  }

  /** Remember that sales named `key` belong to `itemId` and re-link existing ones. */
  linkAlias(key: string, itemId: number): void {
    this.db.prepare('INSERT INTO aliases(alias_key,item_id) VALUES(?,?) ON CONFLICT(alias_key) DO UPDATE SET item_id=excluded.item_id').run(key, itemId)
    const rows = this.db.prepare("SELECT id,quantity,ts FROM events WHERE item_key=? AND kind='sale' AND item_id IS NULL").all(key) as { id: number; quantity: number; ts: number }[]
    this.db.prepare('UPDATE events SET item_id=? WHERE item_key=? AND item_id IS NULL').run(itemId, key)
    for (const e of rows) this.applySaleToStock(e.id, itemId, e.quantity, e.ts)
  }

  /**
   * Sale names linked to items by hand (aliases), with how often each sold and which item they point at.
   * Pass an item id for one item's links, or nothing for every link. An item's own name is never listed.
   */
  linkedNames(itemId?: number): { key: string; name: string; sales: number; itemId: number; itemName: string }[] {
    return this.db
      .prepare(`SELECT a.alias_key AS key,
                       COALESCE((SELECT MIN(item_name) FROM events WHERE item_key = a.alias_key), a.alias_key) AS name,
                       (SELECT COUNT(*) FROM events WHERE item_key = a.alias_key AND kind = 'sale') AS sales,
                       i.id AS itemId, i.name AS itemName
                FROM aliases a JOIN items i ON i.id = a.item_id
                WHERE ?1 IS NULL OR a.item_id = ?1
                ORDER BY i.name COLLATE NOCASE, name COLLATE NOCASE`)
      .all(itemId ?? null) as never
  }

  /**
   * Undo a link made by mistake: the exact reverse of linkAlias. Stock that the linked sales took off the item is
   * given back, those sales go back to "not matched", and the alias is forgotten so future sales stay unmatched.
   * Returns how many units were given back (0 when nothing had been taken).
   */
  unlinkAlias(key: string): number {
    const alias = this.db.prepare('SELECT item_id FROM aliases WHERE alias_key=?').get(key) as { item_id: number } | undefined
    if (!alias) return 0
    const itemId = alias.item_id
    return this.transaction(() => {
      const moves = this.db
        .prepare(`SELECT m.id, m.delta FROM stock_moves m JOIN events e ON e.id = m.event_id
                  WHERE e.item_key = ? AND m.item_id = ? AND m.reason = 'sale'`)
        .all(key, itemId) as { id: number; delta: number }[]
      const giveBack = moves.reduce((n, m) => n - m.delta, 0) // sale moves are negative
      if (giveBack > 0) this.db.prepare('UPDATE items SET on_hand = on_hand + ? WHERE id=?').run(giveBack, itemId)
      for (const m of moves) this.db.prepare('DELETE FROM stock_moves WHERE id=?').run(m.id)
      this.db.prepare('UPDATE events SET item_id=NULL WHERE item_key=? AND item_id=?').run(key, itemId)
      this.db.prepare('DELETE FROM aliases WHERE alias_key=?').run(key)
      return giveBack
    })
  }

  // ---- queries for the UI -------------------------------------------------
  listEvents(f: { kinds?: string[]; from?: number; to?: number; search?: string; character?: string; limit?: number }): SaleRow[] {
    const where: string[] = []
    const args: (string | number)[] = []
    if (f.character) { where.push('character = ?'); args.push(f.character) }
    if (f.kinds?.length) { where.push(`kind IN (${f.kinds.map(() => '?').join(',')})`); args.push(...f.kinds) }
    if (f.from) { where.push('ts >= ?'); args.push(f.from) }
    if (f.to) { where.push('ts <= ?'); args.push(f.to) }
    if (f.search) { where.push('(item_name LIKE ? OR vendor LIKE ? OR counterparty LIKE ?)'); const s = `%${f.search}%`; args.push(s, s, s) }
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC LIMIT ${Math.min(f.limit ?? 500, 5000)}`
    return (this.db.prepare(sql).all(...args) as Record<string, unknown>[]).map(toSaleRow)
  }

  /** `character` limits every figure to one player character; omit it for all characters. */
  summary(from: number, to: number, character?: string) {
    const cf = character ? ' AND character = ?' : ''
    // Queries put {CF} right after their date range; it becomes the character filter (and its argument) when one is chosen.
    const q = (sql: string, ...a: (string | number)[]) =>
      this.db.prepare(sql.replace('{CF}', cf)).all(...a, ...(sql.includes('{CF}') && character ? [character] : [])) as Record<string, number | string>[]
    const totals = q(
      `SELECT COUNT(*) AS sales, COALESCE(SUM(price),0) AS revenue, COALESCE(SUM(quantity),0) AS units
       FROM events WHERE kind='sale' AND ts BETWEEN ? AND ?{CF}`, from, to)[0]
    const spent = q("SELECT COALESCE(SUM(price),0) AS spent FROM events WHERE kind='purchase' AND ts BETWEEN ? AND ?{CF}", from, to)[0]
    const byDay = q(
      `SELECT date(ts,'unixepoch','localtime') AS day, SUM(price) AS revenue, COUNT(*) AS sales
       FROM events WHERE kind='sale' AND ts BETWEEN ? AND ?{CF} GROUP BY day ORDER BY day`, from, to)
    const topItems = q(
      `SELECT item_name AS name, COUNT(*) AS sales, SUM(quantity) AS units, SUM(price) AS revenue
       FROM events WHERE kind='sale' AND ts BETWEEN ? AND ?{CF} GROUP BY item_key ORDER BY revenue DESC LIMIT 15`, from, to)
    const byVendor = q(
      `SELECT vendor AS name, COUNT(*) AS sales, SUM(price) AS revenue
       FROM events WHERE kind='sale' AND ts BETWEEN ? AND ?{CF} GROUP BY vendor ORDER BY revenue DESC`, from, to)
    const byCharacter = q(
      `SELECT character AS name, COUNT(*) AS sales, SUM(price) AS revenue
       FROM events WHERE kind='sale' AND ts BETWEEN ? AND ? GROUP BY character ORDER BY revenue DESC`, from, to)
    return { totals, spent, byDay, topItems, byVendor, byCharacter }
  }

  /** Buyers who bought from your vendors in the range, biggest spender first. `character` limits it to one player character. */
  customerList(from: number, to: number, character?: string): CustomerRow[] {
    const rows = this.db
      .prepare(
        `SELECT counterparty AS buyer, item_name AS itemName, quantity, price, ts FROM events
         WHERE kind='sale' AND counterparty IS NOT NULL AND ts BETWEEN ? AND ?${character ? ' AND character = ?' : ''}`
      )
      .all(from, to, ...(character ? [character] : [])) as unknown as SaleLine[]
    return summarizeCustomers(rows)
  }

  // ---- price history ------------------------------------------------------
  /**
   * One row per item that sold in the range, using per-unit prices (see shared/priceStats.ts).
   * Most-sold items first. `character` limits it to one player character.
   */
  priceList(from: number, to: number, character?: string): PriceRow[] {
    const rows = this.db
      .prepare(
        `SELECT item_key AS key, item_name AS name, ts, price, quantity FROM events
         WHERE kind='sale' AND item_key IS NOT NULL AND ts BETWEEN ? AND ?${character ? ' AND character = ?' : ''}
         ORDER BY ts`
      )
      .all(from, to, ...(character ? [character] : [])) as { key: string; name: string; ts: number; price: number; quantity: number }[]

    const groups = new Map<string, { name: string; points: { ts: number; price: number; quantity: number }[] }>()
    for (const r of rows) {
      const g = groups.get(r.key)
      if (g) { g.points.push(r); g.name = r.name } // rows are oldest first, so the name ends up as the newest spelling
      else groups.set(r.key, { name: r.name, points: [r] })
    }
    return [...groups.entries()]
      .map(([key, g]) => toPriceRow(key, g.name, g.points))
      .sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name))
  }

  /** Every sale of one item (oldest first) plus its summary row, for the detail chart and table. */
  priceSeries(key: string, from: number, to: number, character?: string): PriceSeries {
    const rows = this.db
      .prepare(
        `SELECT item_name AS name, ts, price, quantity, vendor, counterparty AS buyer, character FROM events
         WHERE kind='sale' AND item_key = ? AND ts BETWEEN ? AND ?${character ? ' AND character = ?' : ''}
         ORDER BY ts LIMIT 5000`
      )
      .all(key, from, to, ...(character ? [character] : [])) as { name: string; ts: number; price: number; quantity: number; vendor: string | null; buyer: string | null; character: string }[]
    if (!rows.length) return { row: null, points: [] }
    const points: PricePointRow[] = rows.map((r) => ({ ts: r.ts, price: r.price, quantity: r.quantity, unitPrice: unitPrice(r), vendor: r.vendor, buyer: r.buyer, character: r.character }))
    return { row: toPriceRow(key, rows[rows.length - 1]!.name, rows), points }
  }

  vendorAlerts() {
    return this.db
      .prepare(`SELECT id,character,ts,kind,vendor FROM events WHERE kind IN ('vendor_empty','vendor_maint') AND dismissed_at IS NULL ORDER BY ts DESC LIMIT 20`)
      .all()
  }

  // ---- year-end archive (docs/YEAR_END_PLAN.md) ---------------------------------
  /** Years (local time) that have at least one sale or purchase, newest first. */
  salesYears(): number[] {
    return (this.db.prepare(`SELECT DISTINCT CAST(strftime('%Y', ts, 'unixepoch', 'localtime') AS INTEGER) AS yr FROM events
      WHERE kind IN ('sale','purchase') ORDER BY yr DESC`).all() as { yr: number }[]).map((r) => r.yr)
  }

  /** Sales and purchases per local year, so a closed year's archive can be compared with the database (late mail). */
  yearCounts(): Record<number, YearCount> {
    const out: Record<number, YearCount> = {}
    for (const r of this.db.prepare(`SELECT CAST(strftime('%Y', ts, 'unixepoch', 'localtime') AS INTEGER) AS yr,
      SUM(kind='sale') AS sales, SUM(kind='purchase') AS purchases FROM events WHERE kind IN ('sale','purchase') GROUP BY yr`)
      .all() as { yr: number; sales: number; purchases: number }[]) out[r.yr] = { sales: r.sales, purchases: r.purchases }
    return out
  }

  /**
   * Writes one financial year's archive into `folder`: a full copy of the database plus Sales, Customers and Summary
   * CSVs. Reads only; nothing in this database changes. Each file is written under a temporary name and renamed when
   * complete, so a failure never leaves a half-written archive. Afterwards the copy is opened and its sales for the
   * year counted; a mismatch throws. Writing again replaces that year's files (used after late mail).
   */
  exportYear(year: number, folder: string): { folder: string; files: string[]; sales: number; purchases: number } {
    const { from, to } = yearBounds(year)
    const names = archiveFiles(year)
    const rows = this.listEventsAll(['sale', 'purchase'], from, to)
    const sales = rows.filter((r) => r.kind === 'sale')
    const s = this.summary(from, to)
    const byItem = this.db.prepare(`SELECT item_name AS name, COUNT(*) AS sales, SUM(quantity) AS units, SUM(price) AS revenue
      FROM events WHERE kind='sale' AND ts BETWEEN ? AND ? GROUP BY item_key ORDER BY revenue DESC`).all(from, to) as YearSummary['byItem']
    const summary: YearSummary = {
      year, sales: Number(s.totals!.sales), units: Number(s.totals!.units), revenue: Number(s.totals!.revenue), spent: Number(s.spent!.spent),
      byCharacter: s.byCharacter as unknown as YearSummary['byCharacter'], byVendor: s.byVendor as unknown as YearSummary['byVendor'], byItem
    }

    mkdirSync(folder, { recursive: true })
    const put = (name: string, write: (tmp: string) => void) => {
      const final = join(folder, name)
      const tmp = final + '.tmp'
      rmSync(tmp, { force: true })
      write(tmp)
      renameSync(tmp, final) // replaces an older copy of the same year
      return final
    }
    const files = [
      put(names.db, (tmp) => this.db.prepare('VACUUM INTO ?').run(tmp)), // a complete, consistent copy, even while the app runs
      put(names.sales, (tmp) => writeFileSync(tmp, salesCsv(rows))),
      put(names.customers, (tmp) => writeFileSync(tmp, customersCsv(this.customerList(from, to)))),
      put(names.summary, (tmp) => writeFileSync(tmp, summaryCsv(summary)))
    ]

    // Check the copy really holds the year: same number of sales and purchases as this database.
    const copy = new DatabaseSync(files[0]!, { readOnly: true })
    try {
      const n = (copy.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind IN ('sale','purchase') AND ts BETWEEN ? AND ?`).get(from, to) as { n: number }).n
      if (n !== rows.length) throw new Error(`The archive copy has ${n} sales and purchases for ${year}, but this database has ${rows.length}.`)
    } finally {
      copy.close()
    }
    return { folder, files, sales: sales.length, purchases: rows.length - sales.length }
  }

  /** Every mail row of these kinds in the range, oldest first, with no row limit (the Sales Log stops at 5,000). */
  private listEventsAll(kinds: string[], from: number, to: number): SaleRow[] {
    return (this.db.prepare(`SELECT * FROM events WHERE kind IN (${kinds.map(() => '?').join(',')}) AND ts BETWEEN ? AND ? ORDER BY ts, id`)
      .all(...kinds, from, to) as Record<string, unknown>[]).map(toSaleRow)
  }
}

/** One events row as the Sales Log (and the year archive) shows it. */
function toSaleRow(r: Record<string, unknown>): SaleRow {
  return {
    id: r.id as number, character: r.character as string, ts: r.ts as number, kind: r.kind as SaleRow['kind'],
    vendor: r.vendor as string | null, itemName: r.item_name as string | null, quantity: r.quantity as number,
    uses: r.uses as number | null, price: r.price as number, counterparty: r.counterparty as string | null, city: r.city as string | null,
    planet: r.planet as string | null, itemId: r.item_id as number | null
  }
}

function toPriceRow(key: string, name: string, points: { ts: number; price: number; quantity: number }[]): PriceRow {
  const s = summarize(points)
  return {
    key, name: cleanItemName(name), sales: s.sales, units: s.units, low: s.low!, average: s.average!, high: s.high!,
    lastTs: s.last!.ts, lastUnitPrice: s.last!.unitPrice, recentMedian: s.recentMedian!, previousMedian: s.previousMedian,
    trend: classifyTrend(s.recentMedian, s.previousMedian), crateSizes: s.crateSizes
  }
}

function toItem(r: Record<string, unknown>): InventoryItem {
  return {
    id: r.id as number, name: r.name as string, key: r.key as string, onHand: r.on_hand as number,
    costEach: r.cost_each as number, lowThreshold: (r.low_threshold as number | null) ?? null, notes: r.notes as string,
    archived: r.archived_at != null
  }
}

function toResource(r: Record<string, unknown>): HarvesterResource {
  return {
    id: r.id as number, name: r.name as string, type: r.type as string, concentration: num(r.concentration),
    fromTs: r.from_ts as number, toTs: num(r.to_ts)
  }
}

/** SQLite gives NULL for empty number columns; keep that as null, everything else as a number. */
function num(v: unknown): number | null {
  return v == null ? null : Number(v)
}
