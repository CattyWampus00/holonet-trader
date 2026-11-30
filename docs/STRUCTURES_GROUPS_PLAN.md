# Structures: groups and bulk changes (plan)

Status: All 5 steps DONE (2026-11-30).

## Owner's decisions (2026-11-30)

- **Named sets.** The player makes a set once ("Mineral set"). Each spawn, one form moves the whole set.
- **Packing up ends the resource and clears the planet.** The resource row keeps its dates in history. The deed goes
  to a collapsed Deeds section.
- **A set usually moves all together.** Sometimes a few stay packed, so New spawn has checkboxes. A set is never
  split across two spawns.
- **Names are a code plus a number** (`{type} - {code}{n}`). Each character gets a short code, so Add several can
  suggest the names.
- Factories were not asked about. Any kind can be put in a set (it is only a label); the bulk actions in Step 3 are
  for harvesters.

## The problem (owner, 2026-11-30)

- The owner drops harvesters on 3 characters, usually 3 lots each: 9 rows for one machine type, such as Elite Mineral
  Mining Installation. With every saved type on all 3 characters, that is about 90 rows in one flat list.
- Every new resource spawn, the same resource has to be typed into 9 harvesters, one by one.
- Harvesters move planets every 7 to 21 days. Planet is edited 9 times.
- Packed-up harvesters still show the old resource and planet, and still take space in the list.
- Adding 9 harvesters means filling the same form 9 times.

## Key idea: a "set" of harvesters that move together

Harvesters that are dropped together on one spawn and packed up together are really one unit. Give them a shared
**set** (for example "Mineral set": 9 Elite Mineral Mining Installations on 3 characters).

- A set has one planet and one current resource. Each harvester in it still has its own readings, hopper and
  countdowns (the numbers differ per machine, and mails arrive per machine).
- Changing the set's planet or resource changes every **placed** harvester in it, in one save. Each one gets its own
  resource history row, so the history per harvester stays correct.
- Structures not in a set work exactly as today. Nothing existing has to change.

Database: one new table `structure_sets(id, name, planet, created_ts)` and a column `structures.set_id` (nullable),
added with the same "add column if missing" pattern as Step 8. No data is moved or deleted.

## What changes on screen

### 1. Grouped list instead of one flat list
- Rows are grouped by set, then by kind. Each set is a collapsible header:
  `Mineral set · Yavin · Pehamiv (Conductive Borcarbitic Copper, 90%) · 9 placed`, showing the **soonest**
  countdown of its members (so a closed group still warns).
- A filter row: Character, Kind, Planet, and "Show packed up".
- Structures without a set sit under "Other structures".

### 2. Packed up leaves the list
- Packing up a harvester **ends its current resource** (with the date, so history keeps it) and clears its planet.
  A deed has no planet and extracts nothing.
- Packed-up structures move to a collapsed **Deeds** section at the bottom (like Inventory's Archived section). They
  take no lots and their countdowns stay paused, as today.
- **Pack up set** does this for every harvester in a set in one click (asks to confirm first).

### 3. Move a set to a new spawn (the 9-edits-in-one fix)
A **New spawn** button on the set header opens one form:
- Planet (once).
- Resource name, type and concentration (once). The same inventory matching as today's Resource window.
- Checkboxes for which harvesters go (default: all of the set). Unticked ones stay deeds.

Saving places the ticked harvesters (state Running), sets planet and resource on each, and checks lots per character
first (the same lots rule as today: it refuses if a character would go over 10).

### 4. Add several at once
**Add structure** gets "How many" and "Characters". Example: Elite Mineral Mining Installation, 3 each on 3 characters
creates 9 harvesters, named from a pattern such as `{type} - {initials}{n}`, all in a new or chosen set. Names can be
changed afterwards; mail matching uses them, so they must match the in-game names.

The suggested number continues after the highest one that character already has for that type: adding 3 more after
`- XY3` suggests `- XY4` to `- XY6`.

### 5. Quick readings for a set
A **Readings** button on the set header shows one small row per harvester (maintenance, power, rate, hopper %), so a
check-in round is one form instead of 9 modals. Empty fields are skipped, as today.

## Build steps (each one ships on its own)

1. **Pack up clears resource and planet; Deeds section; filters.** (DONE 2026-11-30)
   - Built: `Store.setStructureState(id, 'packed')` ends the open resource row at the pack-up time and clears the planet
     (`clearPackedUp`). A one-time `clearOldPackedUp` (setting `packedCleared`) does the same for structures packed up
     before this change, dated at their own pack-up time. `transaction()` now nests (an inner call joins the outer one).
   - Pure `splitStructures(list, filter)` and `planetsOf(list)` in `src/shared/structures.ts`, with tests.
   - Structures tab: Character, Kind and Planet filters (not remembered) with Show all; packed-up structures in a
     collapsed **Deeds** section; picking Packed up asks to confirm and says what ends.
   - Checked on a scratch copy of real data: the 9 packed-up chemical extractors moved to Deeds with no planet or
     resource, their old resource kept in history with an end date; the planet filter listed only placed planets;
     packing up a running harvester asked, ended its resource and moved it to Deeds.
2. **Sets:** table and column, "Set" field on Edit, grouped list with collapsible headers and soonest countdown.
   (DONE 2026-11-30)
   - Built: table `structure_sets(id, name UNIQUE NOCASE, created_ts)` and `structures.set_id` (`addSets`).
     **Changed from the plan above:** the set has no planet of its own. Planet and resource stay on each structure,
     and the header shows what its placed members have, so there is one source of truth. Step 3 writes them to every
     member at once.
   - `saveStructure` takes `setName`: a known name (any case) joins that set, a new name makes one, empty means none,
     and a missing `setName` leaves the set alone. A set with no members left is dropped (`dropEmptySets`, also on
     delete). `renameSet` refuses a name another set has. IPC `sets:rename`.
   - Pure `groupBySet` (sets A-Z, "Not in a set" last) and `setSummary` (planets, resources, soonest countdown
     within a week, via `needsAttention`) in `src/shared/structures.ts`, with tests.
   - Structures tab: each set is a header row (name, placed count, characters, resource, planets, soonest countdown,
     Rename). Sets start closed and "Not in a set" open; open or closed is remembered on this PC (localStorage
     `structures.openSets`). With no sets the list looks as before. Deeds rows show their set. Edit has a **Set**
     field with the existing names offered. Rename is its own small window (Electron has no `prompt()`).
   - Checked on a scratch copy of real data: 9 mineral harvesters in a set showed one closed header with Yavin,
     Pehamiv and the soonest Hopper full in red; opening it showed the 9 rows; renaming to another set's name was
     refused with a message, a new name worked; Edit showed the set and offered both names.
3. **New spawn and Pack up set** (bulk planet and resource). (DONE 2026-11-30)
   - Built: `Store.newSpawn(setId, { planet, resource, ids })` sets each ticked member to Running, gives it the planet
     and (harvesters) starts the resource, ending the old one, so each keeps its own history. Ids outside the set are
     ignored; a harvester without a resource name and type is refused. `Store.packUpSet(setId)` packs up every
     placed member (each ends its resource and clears its planet, as in Step 1). IPC `sets:newSpawn`, `sets:packUp`.
   - Pure `lotsIfPlaced(structures, ids)`: lots per character the placement touches. Over 10 shows a warning in the
     window and asks to confirm, like a single save.
   - Every set now has a header, even when all its members are deeds ("0 placed · 9 packed up"), so New spawn can
     place it again. An open header shows only the placed members; deeds stay in the Deeds section.
   - **New spawn** window: planet (offered from planets in use; filled in when the set is on one planet), the Operate
     panel paste line, resource name and type, concentration (optional, one value for all), a checkbox per member
     (all ticked), and "X despawned: archive ..." for the old resources of members that switch. **Pack up** window:
     the count, what ends, and the same archive offer.
   - Found on the way: after a pack-up, the old hopper and rate readings made a just-placed harvester show "Hopper
     full in 8 h". Now hopper and extraction-rate readings only count from the latest pack-up on (`latestValue`);
     maintenance and power still carry over, because a deed keeps its surplus.
   - Checked on a scratch copy of real data: Pack up on a 9-harvester set offered to archive its resource's inventory
     item and moved all 9 to Deeds; New spawn on a packed-up set warned about lots while the other set was still
     placed, then placed 8 of 9 on one planet from a pasted Operate line (the unticked one stayed a deed); the
     header then showed the planet and resource and no stale hopper countdown.
4. **Add several at once** with name pattern. (DONE 2026-11-30)
   - Built: **Add several** button next to Add structure. One window: saved type (its stats are copied), name start
     (the type name by default), set, starts as (Running or Packed up), planet, an optional resource (Operate paste
     line) for running harvesters, and a row per character with its code and how many. The names show live, with a
     lots warning per character.
   - **Changed from the plan:** no separate setting for codes. Pure `guessCode(character, names)` reads the code the
     character's existing names use most (`- CK1`, `- CK2` -> `CK`), else the capitals of the character name. A
     code typed in the window is kept through the new names it creates.
   - Pure `nextNames(taken, base, code, count)` numbers after the highest existing `{base} - {code}{n}` (a name with no
     number counts as 1; any case; other names a structure matches in mail count too), and the batch's own names are
     added as it goes, so two characters never get the same name.
   - `Store.saveStructures(list, resource)`: one transaction, so a failure adds none. IPC `structures:saveMany`.
   - Checked on a scratch copy of real data: the codes came out as the owner's own (from the existing names), 3 each
     on three characters suggested `- XX4` to `- XX6`, the lots warning showed for Running, and adding them as
     Packed up in a new set made 9 deeds with the type's stats.
5. **Quick readings for a set.** (DONE 2026-11-30)
   - Built: a **Readings** button on each set header with placed members opens a grid, one row per placed member:
     Maintenance Pool, Power Reserves (kinds that use power), Rate a minute and Hopper % (harvesters). Each box shows
     the last value in grey; empty boxes and rows are skipped; Hopper % is capped at 100. Tab goes box by box.
   - `Store.addReadings(list)`: one transaction, every reading with the same time. IPC `structures:readings`.
   - Checked on a scratch copy of real data: the 9-harvester set showed 9 rows with the last values as hints; two
     filled rows saved ("Saved 2 readings"), the others kept their old reading.

Pure rules go in `src/shared/structures.ts` with tests: set summary (soonest countdown, placed count), name pattern,
lots check for a bulk placement.

## Still open
- Factories in sets: decide when Step 2 is built.
