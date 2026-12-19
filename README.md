# Budget

A private budget app for your phone and computer. It shows what's safe to spend,
checks a purchase before you make it, and tracks where each paycheck goes.
It runs in your web browser and can be installed like an app. It works offline.

## How your privacy is protected

1. Your budget is stored on your devices only, locked with strong encryption and your PIN.
2. There is no company server, no account with us, no ads and no tracking.
3. Sync (optional) goes through a private GitHub repo that you own. GitHub only ever sees locked, scrambled files.
4. Your **Recovery Kit** code is the master key. Nobody else has it, including us. Keep it on paper.
5. If someone changes or deletes the sync files, the app stops syncing and warns you.
6. **Bank files keep only numbers and a cleaned description.** When you import a CSV or OFX file,
   the app keeps the date, the amount and a short description, nothing else. Card numbers,
   account numbers, balances, pending rows and bank reference ids are never read or saved.
   Descriptions are cleaned first: card and account numbers (any 4 or more digits, also masked
   like `****1234`), emails, phone numbers, postal codes, street addresses and reference codes
   are removed, and the name on any e-transfer or person-to-person payment is replaced with
   "E-transfer sent" / "E-transfer received". Shop names stay ("TIM HORTONS #1234" becomes
   "Tim Hortons"). Before you import, the preview shows exactly what will be saved and what was
   removed, e.g. "Removed from this file: card numbers, 3 names, balances".
7. **Words to always remove.** On the Import screen you can list words, like your own name, that
   are always taken out of anything imported or typed (case and accents don't matter). The list
   stays on this device, locked with your PIN. Saving it also cleans transactions already saved.
   Earlier versions of an edited transaction stay in the encrypted change history.

More detail: [SECURITY.md](SECURITY.md).

## 1. Put the app online (once)

You need two GitHub repos: **this one** (the app's code) and later a **second, private one** for your data.

1. On GitHub, open this repo (your copy of the app).
2. Click **Settings**, then **Pages** in the left sidebar.
3. Under **Build and deployment**, set **Source** to **GitHub Actions**.
4. Click the **Actions** tab. If you see a "Build and deploy" run, wait for the green tick.
   If there isn't one, click **Build and deploy**, then **Run workflow**.
5. Your app is now at `https://YOUR-USERNAME.github.io/REPO-NAME/`. Bookmark it.

On a free GitHub account, Pages only works if this app repo is **public**. That's fine:
it only holds the app's code, never your budget. Your data goes in the private repo.

## 2. Install it

- **iPhone / iPad:** open the address in **Safari**, tap **Share**, then **Add to Home Screen**.
  Always open it from the home screen icon. This also stops Safari from clearing your data.
- **Android:** open the address in **Chrome**, tap the **⋮** menu, then **Add to home screen** (or **Install app**).
- **PC / Mac:** open it in **Chrome** or **Edge** and click the install icon at the right of the
  address bar (or **⋮** → **Cast, save, and share** → **Install page as app**).

## 3. Set up sync between devices (optional)

1. **Make a private data repo.** On GitHub click **+** (top right) → **New repository**.
   Name it something like `budget-data`, choose **Private**, and click **Create repository**.
   Use it only for this app.
2. **Make a sync key (token)** that can only reach that repo. Click your profile picture →
   **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** →
   **Generate new token**.
   - **Token name:** e.g. `Budget sync`.
   - **Expiration:** choose **Custom** and pick a date up to a year away. (Don't pick "No expiration".)
   - **Repository access:** **Only select repositories**, then pick `budget-data`.
   - **Permissions:** click **Add permissions**, choose **Contents**, and set it to **Read and write**.
     GitHub also adds **Metadata: Read-only** by itself. Add nothing else.
   - Click **Generate token** and copy it (it starts with `github_pat_`). GitHub only shows it once.
3. **In the app**, go to **Settings → Sync and security → Set up sync**. Enter your GitHub
   username, the repo name, the token and your Recovery Kit code, then tap **Turn on sync**.
4. **Add your other device.** Install the app there, choose **I already use it on another device**,
   and enter the same repo, a token (the same one, or a new one made the same way) and your
   **Recovery Kit** code. Then pick a PIN for that device.

**Settings → Sync and security** shows when your token expires. Before then, make a new one
the same way, turn sync off on that device and set it up again with the new token.
If a device is lost or a token leaks, delete the token on GitHub's token page right away.

## Back up

Sync is not a backup. Now and then, go to **Settings → Backup file → Save a backup file** and
keep the file somewhere safe, like a USB stick. The file is locked, so it's useless to anyone else.
To restore, use **Restore from a backup file** on the same screen (on a new device it asks for
your Recovery Kit code).

Keep your Recovery Kit on paper. Without it and your PIN, nobody can get your data back.

## Update the app

When new code lands on the `main` branch of this repo, GitHub rebuilds and republishes the app
by itself (watch the **Actions** tab for the green tick). If your copy is a fork, click
**Sync fork** → **Update branch** on the repo's main page to pull in updates.

On each device, open the app, wait a few seconds, close it fully, and open it again.
You now have the new version. Your data is not touched by updates.

---

For developers: `npm ci`, `npm run dev`, `npm test`, `npm run check`, `npm run build`.
The build output in `dist/` works from any sub-path.
