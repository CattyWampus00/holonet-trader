# HoloNet Trader

A desktop app for **SWG** traders. It reads the mail files the game saves when you run `/mailsave`, and turns your vendor sales into a sales log, price history, charts and low-stock warnings for an inventory you enter by hand.

It never connects to the game. It only reads the mail files you save, and everything stays on your computer. It never writes into the game's folders. The one thing it does online is check this repository's Releases page for a newer version (nothing about you or your sales is sent); you can turn that off in Settings.

## Install (players)

1. Download **HoloNet Trader Setup** (`.exe`) from the **Releases** page of this repository.
2. Run it. Windows may show a blue "Windows protected your PC" (SmartScreen) box because the app is not code-signed yet. Choose **More info**, then **Run anyway**.
3. Pick an install folder if you like. The installer puts a **HoloNet Trader** icon on your desktop and in the Start menu.
4. Start the app from that icon.

After that, the installed app updates itself: it checks for a newer release shortly after it starts, downloads it quietly, and installs it when you close the app. Your sales and inventory are kept.

## First run

1. In the game, run `/mailsave` (also `/mail` or `/mai`) so the game writes your mail to disk.
2. Open **Settings** in HoloNet Trader and press **Auto-detect**. If it does not find your launcher folder, press **Browse...** and choose it (the folder that holds `profiles`).
3. The app scans your mail and watches the folder, so new sales appear after each `/mailsave`.

## What it shows

Every tab with dates has quick ranges (Today, 7, 30 and 90 days, This year, All time, Custom) and a character filter.

- **Dashboard:**
  - Revenue, sales, average sale, money spent on purchases, net after purchases, and the value of your stock.
  - A revenue-per-day chart, top items, and totals by character and by vendor.
  - **Out of stock** (red) and **Low stock warning** (amber): empty items and items running low, each in its own A-Z grid.
  - **Needs attention:** structures that run out of maintenance or power, or whose hopper fills, in the next 14 hours.
  - **Vendor empty** notices from your mail, which you can dismiss.
- **Sales Log:** every sale and purchase, with search, a type filter and CSV export.
- **Prices:** what each item really sells for per unit, a recent price, and an up/flat/down trend. It keeps every year.
- **Customers:** every buyer, sorted by credits spent, with purchases, items bought and the last purchase date.
- **Inventory:**
  - Items you count by hand, in single units: a sold crate of 25 removes 25.
  - Sales reduce stock automatically, and you get a warning when an item runs low.
  - **Restock / adjust** records restocks and corrections. **Cost each** can be a fraction such as 0.5, and stock value rounds up to whole credits.
  - **Sales not matched:** link a sale name to an item once and it is remembered. Ignore names you don't track; they go to the **Ignored** list, where **Un-ignore** brings them back.
  - **Archive** items you won't stock again (like a despawned resource). They leave the warnings but keep their history.
- **Structures:**
  - Your harvesters, factories, houses and vendors for each character, with Character, Kind and Planet filters.
  - **Sets:** harvesters that move together (for example 9 on 3 characters). One **New spawn** form puts the whole
    set on a new planet and resource, **Pack up** packs it, and **Readings** takes a round of check-ins in one grid.
    A closed set still shows its soonest countdown.
  - **Add several** adds many of one saved type at once, with names like `- XY4` that continue your own numbering.
  - Packed-up structures move to **Deeds**: their resource ends (kept in history) and their planet clears.
  - Countdowns for maintenance, power and a full hopper, and daily upkeep.
  - Each harvester's resource history, **Empty hopper** (resets the hopper to 0% and restarts the countdowns from the numbers you enter), and the total you collected goes into inventory when you **pack up**.
  - Structure mails (maintenance empty, factory run finished, construction complete) update them automatically.
  - **Transfer** records a structure that moves to another character.
- **Settings:**
  - Mail folder, eight themes, low-stock level and automatic updates.
  - **Financial year** and **Year archive** (see below).
  - Exit and full screen: F11 toggles full screen, Esc leaves it, Ctrl+Q quits.

## End of the year

HoloNet Trader can close a sales year, so the Dashboard, Sales Log and Customers start fresh on Jan 1. **Nothing is deleted.**

1. From **Dec 26** the Dashboard reminds you. Before closing:
   - Run `/mailsave` on every character.
   - Link or ignore anything under **Sales not matched**.
   - Count your vendor stock.
2. Press **Close** and choose a folder, such as Documents. The app saves the year's archive there and checks it:
   - a full copy of its data;
   - **Sales**, **Customers** and **Summary** spreadsheets that open in Excel.

   Only after the archive is saved and checked does the year close.
3. The year ends at midnight on your own PC.
4. What carries over: Prices keeps every year, and stock, structures, links and ignored names carry on.
5. Last year's sales and customers stay in the app. The **Year** choice on the Sales Log and Customers lets you look back.
6. If December mail arrives after you closed, the Dashboard offers to **update the archive**.
7. Closed too early? **Settings > Financial year > Reopen** undoes it.

## Run from source (developers)

You need [Node.js](https://nodejs.org) (LTS). Then either double-click `Launch HoloNet Trader.bat`, or:

```bash
npm install
npm run dev      # run with hot reload
npm test         # tests
npm run dist     # build the Windows installer into release/
```

The `.bat` installs dependencies and builds on its first run. Players do not need it, they use the installer. See `docs/PROJECT_STATUS.md` for how the app is built and what is planned.

## Notes

- Unofficial fan tool. It has no connection to the game's makers.
- Windows only for now.
- Licensed under the MIT license (see `LICENSE`).
