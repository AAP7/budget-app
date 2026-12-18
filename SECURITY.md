# How your budget is kept private

**Short version:** your budget is locked with a key that only your devices and your
Recovery Kit can open. Nothing readable ever leaves your devices. There is no company
server, no account with us, and no tracking.

## What protects what

| Thing | How it's protected |
|---|---|
| Your budget on this phone or PC | Stored locked (AES-256 encryption). Opening the app needs your PIN. A copied browser profile shows only scrambled data until someone works out the PIN (see below). |
| Your PIN | Never leaves the device. Each guess is slowed down on purpose, and after 5 wrong tries the app refuses PINs and asks for your Recovery Kit. Every try is counted *before* it is checked, so closing or reloading the app mid-check doesn't give extra tries. Changing your PIN asks for the current one first. |
| While the app is open | It locks itself after 5 minutes in the background and forgets the key. While unlocked, the key is held in a form that page scripts can use but cannot copy out. |
| Your Recovery Kit | The only "master key". It is never stored anywhere by the app. You write or print it and keep it safe. |
| Sync through GitHub | GitHub only ever receives locked files. It can't read amounts, payees, categories, notes, or device names. |
| Someone changing or deleting sync files | Every file is sealed and chained to the one before it. If a file is changed, moved, replayed or deleted, or the repo is wound back to an old copy, the app stops, shows a warning, and merges nothing. |
| Two devices (or two open tabs) syncing at once | Sync files are only ever added, never replaced. If two saves collide, one waits and tries again on the next round; nothing is overwritten or lost. |
| Your GitHub sync key (token) | Stored locked with your budget's key. Only ever sent to `api.github.com`, in a header (never in a web address), with no cookies. Never written to logs. |
| A backup file | Fully locked: amounts, payees, notes, categories and device names are all inside the encrypted part. It opens with your current device or your Recovery Kit. |
| "Wipe this device" | Deletes every database, setting and cached copy of the app on this device. |

## What it does *not* protect against

- **Losing your Recovery Kit and your PIN.** Nobody, including us, can unlock your data. Keep the kit somewhere safe (and keep a backup file).
- **Someone who knows your PIN and has your unlocked device.** They can see what you can see.
- **Someone who copies the browser's files off your device and guesses the PIN on their own computer.** The 5-try limit only works inside the app. Outside it, each guess still costs 600,000 rounds of work, but a 6-digit PIN only has a million possibilities: a laptop could try them all in a few hours, a gaming graphics card in minutes. Each extra digit makes this 10 times slower (12 digits: many years). Your real defence here is your device's own screen lock and disk encryption (on by default on modern phones). On a computer, or anywhere others could get at the browser's files, choose a 10 to 12 digit PIN.
- **Malware or a hacked browser on your device.** If the device itself is compromised, so is anything shown on it.
- **What GitHub can still see:** that the repo exists, roughly how big it is, how many devices sync, and when they sync. Not the contents.
- **A brand-new device's first sync.** A device that has never synced before trusts what it finds in the repo (it still checks every seal and chain). Warnings about files going missing or wound back start from that first sync.
- **Small, non-secret notes stored unlocked on the device**, so the app can start before you unlock: a random device ID, when the app was set up, the wrong-PIN count, when you last saved a backup, the counts from your last import, and the column layout of bank CSV files you imported. No amounts, payees or balances.
- **Pressing "I did this. Check again from here" after a sync warning.** The app then trusts the repo as it is now. Only press it if you changed the repo yourself.
- **Your GitHub sync key (token) being stolen.** A thief could delete or mess up the sync files (you'd get a warning, and your devices keep their own copy), but could not read them. If this happens, delete the token on GitHub and make a new one.
- **A mistake in this app's code.** The design uses standard, well-reviewed browser cryptography (WebCrypto), but no software is perfect.

## Good habits

1. Keep the Recovery Kit on paper, not in your email or photos.
2. Use a **private** GitHub repo just for this, and a token that can only reach that repo.
3. Save an encrypted backup file now and then (Settings → Backup).
4. If the app ever shows a sync warning, don't ignore it: stop syncing and check which device it names.

<sub>Technical summary: random 256-bit AES-GCM data key, held in memory only as a non-extractable CryptoKey while
unlocked; wrapped on-device by PBKDF2-SHA256 (600,000 rounds) from the PIN, and in the repo by HKDF-SHA256 from a
128-bit Recovery Kit code. Sync files are padded, authenticated (header as AAD), create-only batches per device with a
SHA-256 hash chain; rollback, gaps, tampering and ops claiming another author raise an alarm. Files larger than any
real sync file are refused before download. CSP: scripts from the app's own origin only, no eval, network only to
api.github.com, no frames or plugins; the service worker caches only the app's own files.</sub>
