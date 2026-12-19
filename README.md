# LFS Tech Board (Netlify)

TV scoreboard of technician flagged hours for Lewis Ford service: the main shop and express crew ranked by week hours, a Monday–Saturday breakdown, weekly goals, month to date and shop hours by day.

**Now:** Muse uploads the Lewis Ford tech-hours workbook → the site saves it → TVs refresh themselves.
**Later:** a scheduled Tekion API sync posts the same JSON to the same endpoint, and the board doesn't change.

```
Muse ──POST xlsx/json──▶ /api/ingest ──▶ Netlify Blobs "lfs-tech-board/latest"
                                                          │
TVs: /?key=… ◀── page checks /api/board every 5 min ◀─────┘
```

Same setup as the sales board (`lewis-sales-board`): its own repo, its own Netlify site, an upload token for Muse and a view key for the TVs.

## What's in here

| Path | What it does |
|---|---|
| `public/index.html` | The board. Loads `/api/board`, checks for new data every 5 minutes, and redraws when it changes. Picks the week by the shop's clock (see *Which week is on screen*). Goals, closed days and the Monday switch time are in the `CONFIG` block at the top of the script. |
| `public/upload.html` | Browser upload page for Muse or a person: token, workbook or JSON, then the result. |
| `netlify/functions/ingest.mjs` | `POST /api/ingest`. Takes the workbook (raw bytes or multipart field `file`) or board JSON, then parses, checks and saves it: as `latest`, as `weeks/<Monday>` (the newest upload for that week) and under `history/`. |
| `netlify/functions/board.mjs` | `GET /api/board` returns the latest upload plus `weeks`, the three most recent weeks. `GET /api/status` returns when the last upload came in, how old it is, and any parser warnings. |
| `netlify/lib/handlers.mjs` | The logic behind both endpoints. |
| `netlify/lib/parse-workbook.mjs` | Reads the workbook's Dashboard sheet: the week from the title line, the Main block (teams and solos) and the Express block, with columns found by header name. |
| `netlify/lib/clean.mjs` | Checks every upload and keeps only what the board shows. |
| `scripts/parse-local.mjs` | `npm run parse -- path/to/workbook.xlsx` shows what the site would read from a workbook, without uploading it. |

## Setup

### 1. Deploy to Netlify
This repo deploys to the Netlify project `lfs-techboard` (team Lewis Automotive): Project configuration › Build & deploy › Link repository › GitHub › `lewis306-dot/lfs-tech-board`, branch `main`. Pushes to `main` deploy automatically, and no build command is needed.

### 2. Add Netlify environment variables
Site configuration › Environment variables:

| Variable | Value |
|---|---|
| `INGEST_TOKEN` | A long random string. Muse sends it with every upload. |
| `BOARD_VIEW_KEY` | A second random string. TV links need it, and the board and its data won't load without it. |

Redeploy after adding them.

### 3. Point the TVs at the board

```
https://lfs-techboard.netlify.app/?key=BOARD_VIEW_KEY
```

## What Muse sends

**From a browser:** open `https://lfs-techboard.netlify.app/upload.html`, enter the upload token, choose the workbook (or paste JSON) and click Upload. The page shows the week, the number of techs and teams, the week's hours and any warnings.

**Straight to the endpoint:** use either option below. Both need the same token.

**A. The workbook (same file as today)**

```bash
curl -X POST "https://lfs-techboard.netlify.app/api/ingest" \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" \
  --data-binary @lewis-ford-tech-hours-dashboard.xlsx
```

The workbook has to keep the current layout of its Dashboard sheet:
- The sheet name starts with `Dashboard`, and a title line reads `Week of Mon Dec 14 – Sat Dec 19, 2026`.
- The Main block: a header row starting with `Technician`, then team rows (`TEAM — Dave + Austin`, with SUM formulas over their member rows or indented member rows under them) and solo rows (`Roberto — BATRES, ROBERTO C`), ending at `MAIN SUBTOTAL`. The board name is the part before the dash.
- The Express block: an `EXPRESS` title row, a `Technician` header row, the express techs, ending at `EXPRESS SUBTOTAL`.
- Columns are found by header name, so they can move: `Mon` … `Sat`, and `MTD` (its label in brackets, such as `(Tekion Dec 1–17)`, becomes the board's MTD label).

**B. JSON (more reliable if Muse can build it):** `Content-Type: application/json` with this shape:

```json
{
  "weekStart": "2026-12-14",
  "asOf": "2026-12-17T18:02:00-06:00",
  "mtdLabel": "Dec 1–17",
  "main": [
    { "n": "DAVE", "d": [1.9, 24, 26.2, -0.5, null, null], "mtd": 226.3,
      "with": [ { "n": "Austin", "d": [0.4, null, null, 1.2, null, null], "mtd": 22.2 } ] },
    { "n": "ROBERTO", "d": [1.3, null, null, null, null, null], "mtd": 51.3 }
  ],
  "express": [
    { "n": "DOM", "d": [12.4, 6.6, 15.5, 6.9, null, null], "mtd": 79.4 }
  ]
}
```

- `weekStart` is the Monday of the week. `d` is Monday–Saturday flagged hours by flag date, as on the LFS hour board (`null` = blank).
- `with` lists helpers whose hours count on that tech's row and rank, the way the board adds them.
- `mtd` is Tekion month-to-date flagged hours. `asOf` is optional; without it the upload time is used.

**What comes back:** `200 {"ok":true,"weekStart":"2026-12-14","rows":20,"weekHours":426.3,"warnings":[…]}`. On failure: `401` bad token, `415` not an xlsx, `400`/`422` with the reason.

## Which week is on screen

The board follows the shop's clock (Central time). From Monday at 3 PM until the next Monday at 3 PM it shows that week live. Before 3 PM on Monday it shows last week as a **recap**: final ranks, "short" instead of "to goal", whether the shop made its goal, and how many techs hit goal or super star.

- The site keeps the newest upload for each week, so uploads for the new week on Monday morning don't replace last week's recap.
- If 3 PM Monday comes before the new week's first upload, the board switches anyway and shows the roster with blank days ("New week · no hours posted yet").
- To change the switch, edit `CONFIG.week` (`timeZone`, `switchHour`).

## Goals and closed days

Set in the `CONFIG` block at the top of `public/index.html`:

- **Goals** come from the LFS hour board's colours: main shop 40 a week (super star 50), express 35 (super star 42), 8 a day (super star 10), shop 136 a day (super star 170) and 855 a week (super star 1,060). Weekly goals count Monday–Friday hours only; Saturday counts toward the week total and the rank.
- **Closed days** (Christmas Eve, Christmas, New Year's Day) read "Closed" on the board, and that week's goals shrink to the open weekdays (3 of 5 open means each weekly goal is 3/5 of normal). Add a date to `closed` for any other holiday.

## Is it current?

- **On the TV:** the footer says `Updated Fri 3:10 PM · hours through Thu 12/17` with a green dot. It turns yellow (`Data delayed`) once the data is 26 hours old and red after 50 hours.
- **Monitoring:** `GET /api/status?key=<BOARD_VIEW_KEY>` returns `ok:false` when the data is more than 26 hours old.

## Phase 2: Tekion API

Add `netlify/functions/tekion-sync.mjs` as a scheduled function (`export const config = { schedule: "*/30 * * * *" }`). It pulls Tech Performance (Flagged Hours by Flag Date), applies the board's teams and express crew, builds the JSON above, and saves it with the same `clean()` + `setJSON('latest')` calls. The board and TV links stay the same, and Muse is switched off.
