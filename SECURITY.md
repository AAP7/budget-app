# How your budget is kept private

**Short version:** your budget is locked with a key that only your devices and your
Recovery Kit can open. Nothing readable ever leaves your devices. There is no company
server, no account with us, and no tracking.

## What protects what

| Thing | How it's protected |
|---|---|
| Your budget on this phone or PC | Stored locked (AES-256 encryption). Opening the app needs your PIN. A copied browser profile shows only scrambled data. |
| Your PIN | Never leaves the device. Guessing is slowed down on purpose, and after 5 wrong tries the app asks for your Recovery Kit instead. |
| Your Recovery Kit | The only "master key". It is never stored anywhere by the app. You write or print it and keep it safe. |
| Sync through GitHub | GitHub only ever receives locked files. It can't read amounts, payees, categories, notes, or device names. |
| Someone changing or deleting sync files | Every file is sealed and chained to the one before it. If a file is changed, moved, replayed or deleted, or the repo is wound back to an old copy, the app stops, shows a warning, and merges nothing. |

## What it does *not* protect against

- **Losing your Recovery Kit and your PIN.** Nobody, including us, can unlock your data. Keep the kit somewhere safe (and keep a backup file).
- **Someone who knows your PIN and has your unlocked device.** They can see what you can see.
- **Malware or a hacked browser on your device.** If the device itself is compromised, so is anything shown on it.
- **What GitHub can still see:** that the repo exists, roughly how big it is, how many devices sync, and when they sync. Not the contents.
- **Your GitHub sync key (token) being stolen.** A thief could delete or mess up the sync files (you'd get a warning, and your devices keep their own copy), but could not read them. If this happens, delete the token on GitHub and make a new one.
- **A mistake in this app's code.** The design uses standard, well-reviewed browser cryptography (WebCrypto), but no software is perfect.

## Good habits

1. Keep the Recovery Kit on paper, not in your email or photos.
2. Use a **private** GitHub repo just for this, and a token that can only reach that repo.
3. Save an encrypted backup file now and then (Settings → Backup).
4. If the app ever shows a sync warning, don't ignore it: stop syncing and check which device it names.

<sub>Technical summary: random 256-bit AES-GCM data key; wrapped on-device by PBKDF2-SHA256 (600,000 rounds)
from the PIN, and in the repo by HKDF-SHA256 from a 128-bit Recovery Kit code. Sync files are padded,
authenticated, append-only batches per device with a SHA-256 hash chain; rollback, gaps and tampering raise an alarm.</sub>
