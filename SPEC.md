# Budget app: build spec (v1)

A private, phone-first budgeting web app (PWA). One person. Data lives only on their devices
(IndexedDB). Optional end-to-end encrypted sync through their own private GitHub repo. $0.
No servers, no analytics, no third-party runtime code. Must work offline.

Design reference (static HTML mockups, read for layout, copy, colors):
`/home/user/v2/project/*.dc.html` — Main (Home), Review, Add, Afford (Can I afford it?),
Budget, Receipt (paycheck receipt), Goals (Savings), Sync (Sync and security).
No Forecast screen. Phone only (390px wide target, must also be usable on a PC browser).

Look: background #F5F6F3, ink #14181D, muted #59616A (and #3E464E), blue #2250C8 (#173a94 dark,
#E8EEFC tint), green #1E7A4C (#E6F2EB tint), amber #B4530C (#8F420A text, #FBEDE2 tint),
red #B42318 only for "balance goes below zero". Cards white, radius 16–20px.
Fonts: Inter for text, Space Grotesk for big numbers and titles — BUNDLED locally? No: use the
system font stack fallback `Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif` and
`'Space Grotesk', ui-rounded, system-ui, sans-serif`; do NOT load Google Fonts (no CDNs).
Tabular numbers for money. Touch targets ≥ 44px. Every color signal also has text.

## Layout of the code

```
src/core/types.ts        shared types (exists, do not change without telling the lead)
src/core/hlc.ts          hybrid logical clock
src/core/ids.ts          random ids (crypto.randomUUID), deterministic import keys (SHA-256 hex)
src/core/db.ts           tiny IndexedDB wrapper (kv + op log), works with fake-indexeddb in tests
src/core/store.ts        op log -> materialized State, subscribe, mutate helpers
src/core/dates.ts        local-date helpers (no timezone bugs: work on 'YYYY-MM-DD' strings)
src/core/money.ts        all budget math (rules below)
src/core/afford.ts       Can I afford it?
src/core/receipt.ts      paycheck receipt
src/core/rules.ts        auto-categorise (rules, then same payee history)
src/core/import.ts       CSV (with column mapping + saved mappings) and OFX/QFX parsing, dedupe
src/core/format.ts       money/date formatting with Intl
src/core/example.ts      example data matching the mockups (Dec 2026), for "Try with example data"
src/core/crypto.ts       WebCrypto: keys, wrapping, blob encryption
src/core/sync/transport.ts  Transport interface + FakeTransport (in-memory, for tests)
src/core/sync/github.ts  GitHub Git Data API transport (fetch, fine-grained token)
src/core/sync/engine.ts  push/pull encrypted op batches, hash chain, rollback alarm
src/ui/...               Svelte 5 components (runes), hash router
src/main.ts, index.html, public/manifest.webmanifest, public/sw.js, public/icon.svg
tests/*.test.ts          vitest
```

## Store contract (src/core/store.ts)

```ts
export interface Store {
  state(): State;                       // current materialized state (treat as read-only)
  subscribe(fn: (s: State) => void): () => void;
  put<E extends Entity>(entity: E, row: { id: ID } & Record<string, unknown>): Promise<void>; // full or partial row; creates ops
  patch(entity: Entity, id: ID, value: Record<string, unknown>): Promise<void>;
  remove(entity: Entity, id: ID): Promise<void>;    // writes { deleted: true }
  setPlan(value: Partial<Plan>): Promise<void>;
  setSettings(value: Partial<Settings>): Promise<void>;
  batch(fn: () => Promise<void>): Promise<void>;    // many changes, one notify
  // sync hooks
  deviceId: string;
  localOpsSince(seq: number): Promise<{ seq: number; ops: Op[] }>; // this device's own ops after seq
  applyRemote(ops: Op[]): Promise<void>;           // idempotent, any order
  exportAll(): Promise<Op[]>;                      // every op (for backup file)
  replaceAll(ops: Op[]): Promise<void>;            // restore from backup
}
export async function openStore(opts?: { dbName?: string; deviceId?: string }): Promise<Store>;
export function emptyState(): State;
export function materialize(ops: Op[]): State;     // pure; order-independent; idempotent
```
Rows with `deleted: true` are dropped from State. Category `mergedInto` is resolved by selectors.

## Money rules (src/core/money.ts) — implement exactly

Let `today` be an ISODate passed in (never read the clock inside core).
- Month = calendar month of today. `daysInMonth`. `daysLeft` = days from today through month end,
  COUNTING today (Dec 18 → 14).
- Category of a txn = splits if present, else categoryId (resolve mergedInto). Uncategorised money-out
  counts as everyday "Uncategorised". Transfers (group 'transfer') and income never count as spending.
  Deleted txns ignored. Unreviewed txns count under their guessed category.
- `everydayBudget` = sum of monthlyBudget of everyday categories. `everydaySpent` = −sum of everyday
  money-out this month (refunds in an everyday category reduce spent).
- `safeToSpend` = max(0, everydayBudget − everydaySpent). `overBy` = max(0, everydaySpent − everydayBudget).
- `perDay` = floor(safeToSpend / daysLeft) (whole dollars for display; keep cents internally).
- Bills: billsPlanned = sum of bills budgets. A bill is paid this month if a txn in that category exists
  this month. `billsPaid` = −sum of bill txns this month. Unpaid bills list with due dates.
- `spent` (Home bar) = billsPaid + everydaySpent; `planned` = billsPlanned + everydayBudget.
- Pace = billsPaid-due-so-far (planned amount of bills with dueDay ≤ today's day) + everydayBudget ×
  (dayOfMonth / daysInMonth). `paceDiff` = spent − pace (positive = over pace), rounded to $10 for
  display. `spentPct` = spent/planned, `pacePct` = pace/planned.
- Everyday rows: per category {spent, budget, left, pct, warn = spent/budget > 0.85}.
- Flags (max 3, in order): unpaid bill due within 3 days ("Hydro bill due Saturday $96"), any everyday
  category ≥ 85% ("Eating out is at 92% with 14 days left"), savings goals short.
- Week: weeks start Monday (settings.weekStart), cut at month end. `weekDaysLeft` = days from today
  through min(week end, month end), counting today. `weekFree` = perDay × weekDaysLeft (cents:
  floor(safeToSpend/daysLeft) × weekDaysLeft). `weekSpent` = everyday spent from week start (or month
  start, whichever later) through today. `weekTotal` = weekFree + weekSpent.
- Pay split ("Pay this month" bar): monthlyPay; bills = billsPlanned; everyday = everydayBudget;
  savings = sum of goal.monthly + sum of borrowed.monthly; notPlanned = monthlyPay − the rest (can be negative → show "Over-planned by").
- Goals: need per month = ceil((target − saved) / monthsLeft) where monthsLeft = months from NEXT month
  through targetMonth inclusive (min 1). status: contribution = monthly + any pay-back of a borrowed amount; on track if contribution ≥ need, else short by need − contribution.
  savedTotal = sum saved. savedByMonth: last 6 months from txns in 'savings' group categories (money moved to savings, positive amounts).
- Accounts: balance = openingBalance + sum of txns on that account dated after balanceDate.

Expose:
```ts
export function monthSummary(s: State, today: ISODate): MonthSummary;
export function goalsSummary(s: State, today: ISODate): GoalsSummary;
export function accountBalances(s: State): { account: Account; balance: Cents }[];
```
(Define the result interfaces in money.ts, fully typed and documented.)

## Can I afford it? (src/core/afford.ts)

`affordCheck(s, today, amount: Cents): AffordResult` with
`verdict: 'easy' | 'tight' | 'no'`, `title`, `body`, `options: {title, tag, body, best: boolean, action: 'buy'|'remind'|'goal'|'from-goal'|'spread'}[]`,
`cta: {label, action}`, `lowest: {balance: Cents, date: ISODate, belowZero: boolean}`.
- easy if amount ≤ 25% of safeToSpend; tight if amount ≤ safeToSpend; else no.
- easy: body "Safe to spend goes from $A to $B. That's still about $X a day until <month end>."
- tight: options: wait for next paycheck (best; date = next payday from plan), buy now ($Y a day),
  use a goal (among goals with saved ≥ amount, the one with most saved, but emergency-type goals — named like
  "emergency", "rainy day", "cushion", "safety" — come after every other goal: an emergency fund is the last resort
  for a want; show its new saved and the extra per month, on top of its monthly + any pay-back, to stay on track).
- no: options: save up (new goal at ~ (amount/3) per month, target = 3 months), spread over 3 months, borrow from emergency-type goal (largest saved).
- lowest: project the chequing account balance day by day from today to the day before the payday after next:
  start = chequing balance; subtract the purchase today; add the usual paycheck (monthlyPay ÷ paychecksPerMonth) on each
  real pay date from the schedule (days of the month: one paycheck per listed day, even when two clamp to one date);
  subtract unpaid bills on their due days and next month's bills on their due days; subtract perDay-based
  everyday spending (everydayBudget / daysInMonth per day). Return the minimum.
Copy must be plain, warm and short. Money formatted with format.ts.

## Pay schedule (src/core/dates.ts, types.ts `PaySchedule`)

`plan.schedule` (optional): weekly / biweekly (every 7 / 14 days from `anchor`, any real payday, past or future),
everyNDays (every 2–60 days from `anchor`), monthlyDays (days 1–31, 31 = last day, clamped). Absent or invalid →
monthlyDays from `plan.payDays` (older data behaves exactly as before). Helpers take a plan, a schedule or a day list:
`payDatesInMonth`, `nextPayDate`, `nextPayDates`, `paychecksOn(date)`, `paychecksIn(month)`, `paychecksPerMonth`
(average: weekly 52/12, biweekly 26/12, everyNDays 365.25/12/N, monthlyDays = number of distinct days).
monthlyPay stays the plan basis. For per-paycheck entry, monthlyPay = round(paycheck × paychecksPerMonth) and
`plan.paycheck` keeps the typed amount. A monthlyDays schedule also writes payDays (older devices agree).
The store validates `schedule` as one field (bad kinds, every out of range, unreal dates are refused).
UI (Onboarding pay step, Settings → Pay): Weekly · Every 2 weeks · Twice a month · Monthly · Custom (every N days or
on set dates), "About $X a month", and the next 3 paydays as a preview.

## Paycheck receipt (src/core/receipt.ts)

`paycheckReceipt(s, txnId): Receipt` for an income txn. share = amount / monthlyPay. expected = monthlyPay ÷ paychecksPerMonth.
Each plan line per paycheck = monthly amount ÷ paychecksPerMonth. Repeating schedules: a paycheck beyond floor(paychecksPerMonth)
in its month (3rd with every 2 weeks, 5th weekly; matched to the nearest scheduled payday) is `extra`: all of it is Not planned yet,
note "3rd paycheck this month: nothing is planned for it yet. …", no suggestion, never short.
Lines: Fixed bills (billsPlanned × share), Everyday (everydayBudget × share), To savings (per goal × share, listed in sub),
Not planned yet (remainder). Round to whole dollars so lines sum exactly to the paycheck (put rounding in the last line).
If the paycheck is short (less than its expected share), trim in this order: Not planned yet → savings (largest gap first) → everyday. Bills never cut. Include `short: boolean` and a note.
`suggestion`: if notPlanned > 0 and a goal is short, suggest sending min(notPlanned, ceil(short/paychecksPerMonth)) per paycheck to that goal (monthlyIncrease = round(per × paychecksPerMonth)).
`latestPaycheck(s): Txn | null`.

## Import (src/core/import.ts)

- `parseCSV(text)` → rows (handles quotes, commas, CRLF, BOM). `guessMapping(headers)` → {date, payee, amount | debit+credit, account?}.
  Dates: YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY (detect by values > 12), 'Dec 17, 2026'.
- `parseOFX(text)` → STMTTRN list (DTPOSTED, TRNAMT, NAME/MEMO, FITID). SGML and XML forms.
- `toTxns(rows, accountId)`; importKey = sha256(accountId|date|amount|normalizedPayee|k) where k counts identical rows in the file; OFX uses sha256(accountId|FITID).
- `planImport(s, txns)` → {fresh, duplicates, matched} — duplicates by importKey; matched = manual entries (no importKey) with same amount, date within ±4 days, similar payee → merge (keep manual category, add importKey).
- New imported txns: reviewed=false, categoryId from rules.ts guess.

## Auto-categorise (src/core/rules.ts)

`guessCategory(s, payee): { categoryId: ID | null; reason: string }` — user Rules first ("your rule"), then most common category for the same normalized payee among reviewed txns ("same as your last N visits"), else null ("Pick one"). Normalize: lowercase, strip digits/#/*, collapse spaces, drop common suffixes (inc, ltd, ca, com).
`suggestRuleAfter(s, payee, categoryId)`: after 2 corrections to the same category, return a Rule to offer.

## Security & sync (src/core/crypto.ts, src/core/sync/*)

- Data key (DEK): 32 random bytes, AES-GCM 256. Never derived from a password.
- Recovery Kit code: 128 random bits → shown as 26 base32 chars in groups of 4 (Crockford alphabet). Wrap DEK with
  HKDF-SHA256(code) → AES-GCM key. 
- Device PIN (6+ digits) wraps DEK for daily unlock: PBKDF2-SHA256 600,000 iterations + random 16-byte salt.
  After 5 wrong PINs, require the Recovery Kit. Store wrapped DEK + salt in IndexedDB; DEK lives in memory only while unlocked.
  Optional later: WebAuthn PRF (not in v1).
- Local data at rest: the op log in IndexedDB is stored ENCRYPTED with the DEK (each record AES-GCM with random IV),
  so a copied browser profile reveals nothing without the PIN/Recovery Kit. The store therefore needs a DEK to open:
  `openStore({ key })`. (Lead decision: db.ts encrypts values transparently when given a CryptoKey.)
- Blob format for sync files: magic 'BGT1' | version byte | header JSON length (u16) | header JSON {device, seq, prevHash, epoch, iv(b64)} | ciphertext.
  AAD = the header bytes. Content = gzip(JSON ops) if CompressionStream exists, else JSON; pad to next power of two ≥ 4 KiB.
- Repo layout: `keys/keyring.json` {version, wraps: {recovery: {iv, ct}}} (DEK wrapped by recovery code ONLY — the PIN never leaves the device);
  `devices/<deviceId>/<seq>.bin` append-only batches; each device writes only its own folder.
- Engine: `sync(store, transport, key, local: SyncLocalState)`: list remote, for each other device fetch files with seq > lastSeen,
  verify hash chain (prevHash = SHA-256 of previous file bytes), decrypt, applyRemote. Then push own new ops as one batch.
  Rollback/tamper alarm: if a device's remote files are fewer than lastSeen or a hash mismatches → throw SyncAlarm with a plain message; never merge.
  Return {pulled, pushed, devices: {id, lastSeq, lastSeenAt}[]}. Keep a heartbeat time in each batch header.
- GitHubTransport (fetch, `Authorization: Bearer <token>`, `X-GitHub-Api-Version: 2022-11-28`):
  read: GET /repos/{o}/{r}/git/ref/heads/main (ETag/If-None-Match), GET git/trees/{sha}?recursive=1, GET git/blobs/{sha} (base64).
  write: POST git/blobs, POST git/trees (base_tree), POST git/commits, PATCH git/refs/heads/main (retry once on 422 after re-reading).
  Empty repo (409 or 404 on ref): create the first file with PUT /contents/{path} then continue.
  Fixed commit author/message ("sync"). Errors mapped to plain messages (bad token, no access, rate limited, offline).
- FakeTransport: same interface, in memory, can simulate deleting files and tampering (for tests).
- Pairing a new device: enter repo + token + Recovery Kit code → fetch keyring → unwrap DEK → set a new PIN → pull all.

## UI (src/ui)

Svelte 5 runes. Hash routes: #/ (Home), #/review, #/add, #/afford, #/budget, #/receipt/:txnId, #/savings, #/sync, #/settings, #/import, #/onboarding, #/lock.
Bottom tab bar on Home, Review, Budget, Savings: Home · Review · (+ Add) · Budget · Savings. Other screens have a back chevron.
Match the mockups' layout and copy closely, but numbers come from core selectors (never hard-coded).
First run: welcome → "Try it with example data" or "Set up my budget" (how often you're paid + paycheck or pay per month, bills with due days,
everyday categories with budgets, savings goals, account balances) → create PIN → show Recovery Kit (write it down, confirm 4 chars) → Home.
Lock screen on open and after 5 minutes hidden. Settings: currency/locale, export encrypted backup file (download), restore backup,
CSV/OFX import, rules list, categories edit, sync setup (repo, token with link to GitHub's fine-grained token page, Recovery Kit), wipe this device.
Add screen: keypad fills cents from the right, payee chips from recent payees, category guess, Today/account/note, "Just check" → afford with the amount.
iOS: if not installed to Home Screen (navigator.standalone false on iOS Safari), show a gentle banner explaining "Add to Home Screen" keeps data safe.
Call navigator.storage.persist() on first run.

## Quality bar

- `npm test` green, `npm run check` clean, `npm run build` works.
- Core is pure TS with no DOM except crypto.subtle / indexedDB (both available in Node 22 + fake-indexeddb).
- No innerHTML / {@html}. Treat imported text as text.
- CSP meta tag in index.html: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src https://api.github.com; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'.
