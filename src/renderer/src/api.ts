import type { ThemeId } from '@shared/themes'
import type { CustomerRow, DetectedLocation, HarvesterResource, InventoryItem, MachineType, MachineTypeInput, PriceRow, PriceSeries, SaleRow, ScanResult, Structure, StructureInput, StructureMail, StructureReading } from '@shared/types'
import type { StructureState } from '@shared/structures'
import type { LateMail } from '@shared/yearArchive'

export interface Settings { serverDir: string | null; lowThreshold: number; location: DetectedLocation | null; theme: ThemeId; autoUpdate: boolean; salesYearStart: number | null; closedYears: number[]; closeSnoozed: number | null; version: string }
export interface ArchiveResult { folder: string; files: string[]; sales: number; purchases: number }
export interface Row { name: string; sales: number; revenue: number; units?: number }
export interface Summary {
  totals: { sales: number; revenue: number; units: number }
  spent: { spent: number }
  byDay: { day: string; revenue: number; sales: number }[]
  topItems: Row[]
  byVendor: Row[]
  byCharacter: Row[]
}
export interface Unmatched { key: string; name: string; sales: number; units: number }
export interface IgnoredName { key: string; name: string; sales: number }
export interface LinkedName { key: string; name: string; sales: number; itemId: number; itemName: string }
export interface VendorAlert { id: number; character: string; ts: number; kind: 'vendor_empty' | 'vendor_maint'; vendor: string | null }
export interface ItemInput { id?: number; name: string; onHand: number; costEach: number; lowThreshold: number | null; notes: string }

export interface Api {
  getSettings(): Promise<Settings>
  setThreshold(n: number): Promise<void>
  setTheme(id: ThemeId): Promise<void>
  setAutoUpdate(on: boolean): Promise<void>
  /** Year-end close: folder picker, archive, then the year closes. null = cancelled; an error leaves the year open. */
  closeYear(year: number): Promise<ArchiveResult | { error: string } | null>
  /** Reopens the newest closed year (its archive files stay). */
  reopenYear(year: number): Promise<void>
  /** "Not now" on the year-end reminder. */
  snoozeClose(year: number): Promise<void>
  salesYears(): Promise<number[]>
  /** Asks for a folder, then writes the year's archive there. null = the player cancelled. */
  exportYear(year: number): Promise<ArchiveResult | { error: string } | null>
  openArchiveFolder(): Promise<void>
  /** Closed years whose archive is missing mail imported after it was saved. */
  lateMail(): Promise<LateMail[]>
  /** Rewrites a closed year's archive in its saved folder (asks for one only if it is gone). null = cancelled. */
  updateArchive(year: number): Promise<ArchiveResult | { error: string } | null>
  /** "Not now" on the late-mail notice, until more mail for that year arrives. */
  dismissLateMail(year: number): Promise<void>
  quitApp(): Promise<void>
  toggleFullScreen(): Promise<void>
  detectLocations(): Promise<DetectedLocation[]>
  pickLocation(): Promise<DetectedLocation[]>
  setLocation(dir: string): Promise<ScanResult | null>
  scan(): Promise<ScanResult | null>
  events(f?: { kinds?: string[]; from?: number; to?: number; search?: string; character?: string; limit?: number }): Promise<SaleRow[]>
  summary(from: number, to: number, character?: string): Promise<Summary>
  customerList(from: number, to: number, character?: string): Promise<CustomerRow[]>
  priceList(from: number, to: number, character?: string): Promise<PriceRow[]>
  priceSeries(key: string, from: number, to: number, character?: string): Promise<PriceSeries>
  vendorAlerts(): Promise<VendorAlert[]>
  structureMails(): Promise<StructureMail[]>
  vendorNames(): Promise<string[]>
  dismissMail(id: number): Promise<void>
  linkMail(eventId: number, structureId: number): Promise<void>
  removeStructureName(id: number, name: string): Promise<void>
  transferStructure(id: number, to: string): Promise<void>
  listItems(): Promise<InventoryItem[]>
  saveItem(i: ItemInput): Promise<number>
  deleteItem(id: number): Promise<void>
  adjustStock(id: number, delta: number, reason: string): Promise<void>
  /** Archive (retire) an item, or restore it. */
  setArchived(id: number, archived: boolean): Promise<void>
  unmatched(): Promise<Unmatched[]>
  ignoreName(key: string): Promise<void>
  unignoreName(key: string): Promise<void>
  ignoredNames(): Promise<IgnoredName[]>
  machineTypes(): Promise<MachineType[]>
  saveMachineType(t: MachineTypeInput): Promise<number>
  deleteMachineType(id: number): Promise<void>
  structures(): Promise<Structure[]>
  saveStructure(s: StructureInput): Promise<number>
  /** Add several at once; running harvesters start the resource if one is given. */
  saveStructures(list: StructureInput[], resource: { name: string; type: string; concentration: number | null } | null): Promise<number[]>
  renameSet(id: number, name: string): Promise<void>
  /** Place the chosen members of a set on one planet with one resource. Returns how many were placed. */
  newSpawn(setId: number, input: { planet: string; resource: { name: string; type: string; concentration: number | null } | null; ids: number[] }): Promise<number>
  /** Pack up every placed member of a set. Returns how many. */
  packUpSet(setId: number, totals: Record<number, number>): Promise<number>
  deleteStructure(id: number): Promise<void>
  setStructureState(id: number, state: StructureState): Promise<void>
  addReading(id: number, r: Omit<StructureReading, 'ts'>): Promise<void>
  /** A round of readings for several structures at once; empty ones are skipped. Returns how many were saved. */
  addReadings(list: { id: number; reading: Omit<StructureReading, 'ts'> }[]): Promise<number>
  setHarvesterResource(id: number, res: { name: string; type: string; concentration: number | null }): Promise<void>
  resourceHistory(id: number): Promise<HarvesterResource[]>
  /** Which inventory item a resource's harvest would go to (itemId null = a new item with this name). */
  resourceTarget(res: { name: string; type: string }): Promise<{ itemId: number | null; itemName: string }>
  emptyHopper(id: number, r: { surplusMaint: number | null; surplusPower: number | null; extractionRate: number | null }): Promise<void>
  packUp(id: number, collected: number | null): Promise<{ itemName: string; created: boolean } | null>
  hopperLog(id: number): Promise<{ ts: number; resource: string; amount: number }[]>
  linkAlias(key: string, itemId: number): Promise<void>
  /** One item's links, or every link when no id is given. */
  linkedNames(itemId?: number): Promise<LinkedName[]>
  /** Resolves to the number of units given back to stock. */
  unlinkAlias(key: string): Promise<number>
  onDataChanged(cb: () => void): () => void
}

export const api = (window as unknown as { api: Api }).api

export const credits = (n: number) => Math.round(n).toLocaleString('en-US')
export const dateTime = (ts: number) => new Date(ts * 1000).toLocaleString()
export const dayStart = (daysAgo: number) => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return Math.floor(d.getTime() / 1000) - daysAgo * 86400
}
