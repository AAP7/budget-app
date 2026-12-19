<script lang="ts">
  import TopBar from '../components/TopBar.svelte';
  import Icon from '../components/Icon.svelte';
  import PinPad from '../components/PinPad.svelte';
  import { app, store } from '../session.svelte';
  import { toast } from '../toast.svelte';
  import { syncService, plainError } from '../lib/sync.svelte';
  import { SyncSetupError } from '../../core/sync/engine';
  import { downloadBackup, lastBackupAt } from '../lib/backup';
  import { markRecoveryChecked, setNewPin, unlockWithPin, MAX_PIN_TRIES, NEW_PIN_MIN, PIN_MAX } from '../lib/vault';
  import { APP_VERSION } from '../lib/version';
  import { date } from '../lib/fmt';
  import { formatAgo, plural } from '../../core/format';
  import { NEW_TOKEN_URL } from '../../core/sync/github';
  import { normalizeRecoveryCode, unwrapWithRecovery } from '../../core/crypto';

  let now = $state(Date.now());
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(t);
  });

  let backupAt = $state<number | undefined>(undefined);
  lastBackupAt().then((v) => (backupAt = v));

  const opCount = $derived.by(() => {
    void app.state; // recount when data changes
    return app.store?.opCount() ?? 0;
  });

  const localDay = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  // ---- devices
  const devices = $derived.by(() => {
    const list = syncService.devices.map((d) => ({
      id: d.id,
      name: d.id === syncService.deviceId ? `This ${deviceNoun(syncService.deviceName)}` : d.name || `Device ${d.id.slice(0, 6)}`,
      sub:
        d.id === syncService.deviceId
          ? syncService.lastSyncAt ? `Synced ${formatAgo(syncService.lastSyncAt, now)} · PIN lock` : 'Not synced yet · PIN lock'
          : d.lastSeenAt ? `Last synced ${formatAgo(d.lastSeenAt, now)}` : 'Waiting for its first sync',
      me: d.id === syncService.deviceId,
    }));
    if (!list.some((d) => d.me)) {
      list.unshift({
        id: syncService.deviceId,
        name: `This ${deviceNoun(syncService.deviceName)}`,
        sub: syncService.configured ? 'Not synced yet · PIN lock' : 'Not syncing · PIN lock',
        me: true,
      });
    }
    return list;
  });
  function deviceNoun(name: string) {
    if (/phone|iPhone/i.test(name)) return 'phone';
    if (/iPad|tablet/i.test(name)) return 'tablet';
    if (/PC|Mac|computer/i.test(name)) return 'computer';
    return 'device';
  }
  let showAddDevice = $state(false);

  // ---- checks
  interface Check { name: string; sub: string; ok: boolean; action?: { label: string; run: () => void } }
  const checks = $derived.by((): Check[] => {
    const out: Check[] = [];
    const rc = app.vault?.recoveryCheckedAt;
    out.push(
      rc
        ? { name: 'Recovery Kit', sub: `Written down and checked ${date(localDay(Date.parse(rc)), 'short')}`, ok: true }
        : { name: 'Recovery Kit', sub: 'Not checked yet', ok: false, action: { label: 'Check it', run: () => (checkingKit = true) } },
    );
    if (syncService.configured) {
      const exp = syncService.tokenExpiresAt;
      const days = exp ? Math.floor((exp - now) / 86_400_000) : null;
      out.push(
        days === null
          ? { name: 'Sync key', sub: `Working for ${syncService.repoLabel}`, ok: !syncService.error }
          : days < 0
            ? { name: 'Sync key', sub: 'Expired. Make a new one and set up sync again.', ok: false }
            : { name: 'Sync key', sub: days < 14 ? `Expires in ${plural(days, 'day')}` : `Good until ${date(localDay(exp!), 'monthYear')}`, ok: days >= 14 },
      );
      out.push(
        syncService.alarm
          ? { name: 'Something changed in the sync repo', sub: 'Sync is paused. See below.', ok: false }
          : {
              name: 'Nothing missing or changed',
              sub: syncService.devices.length > 1
                ? `${syncService.devices.length === 2 ? 'Both' : `All ${syncService.devices.length}`} devices agree on all ${opCount.toLocaleString()} changes`
                : `All ${opCount.toLocaleString()} changes check out`,
              ok: true,
            },
      );
    } else {
      out.push({ name: 'Sync key', sub: 'Sync is off. Everything stays on this device.', ok: true });
    }
    out.push({ name: 'App version', sub: `Version ${APP_VERSION}, works offline`, ok: true });
    const age = backupAt ? Math.max(0, Math.floor((now - backupAt) / 86_400_000)) : null;
    out.push({
      name: 'Backup file',
      sub: age === null ? 'Never saved' : age === 0 ? 'Saved today' : `Last saved ${plural(age, 'day')} ago`,
      ok: age !== null && age <= 30,
      action: { label: 'Save now', run: () => void saveBackup() },
    });
    return out;
  });

  async function saveBackup() {
    if (!app.key) return;
    try {
      await downloadBackup(store(), app.key);
      backupAt = Date.now();
      toast.show('Backup saved. Keep it somewhere safe, like a USB stick.');
    } catch (e) {
      toast.show(plainError(e));
    }
  }

  // ---- Recovery Kit re-check
  let checkingKit = $state(false);
  let kitCode = $state('');
  let kitError = $state('');
  async function checkKit(e: SubmitEvent) {
    e.preventDefault();
    kitError = '';
    try {
      await unwrapWithRecovery(app.vault!.recovery, kitCode, { extractable: false });
      await markRecoveryChecked();
      await app.refreshVault();
      checkingKit = false;
      kitCode = '';
      toast.show('Your Recovery Kit works.');
    } catch (err) {
      kitError = plainError(err);
    }
  }

  // ---- set up sync
  let owner = $state('');
  let repo = $state('');
  let token = $state('');
  let code = $state('');
  let busy = $state(false);
  let setupError = $state('');
  let otherBudget = $state(false);
  let replacing = $state(false);
  async function useRepoBudget() {
    busy = true;
    const prefill = { owner: owner.trim(), repo: repo.trim(), token: token.trim() };
    token = '';
    code = '';
    await app.replaceWithRepo(prefill);
  }
  let showSetup = $state(false);
  async function setup(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    setupError = '';
    otherBudget = false;
    replacing = false;
    try {
      await syncService.setup(owner, repo, token, code);
      token = '';
      code = '';
      showSetup = false;
      toast.show('Sync is on.');
    } catch (err) {
      setupError = plainError(err);
      otherBudget = err instanceof SyncSetupError && err.otherBudget;
    } finally {
      busy = false;
    }
  }

  async function syncNow() {
    const ok = await syncService.syncNow();
    if (ok) toast.show('Synced.');
  }

  async function turnOff() {
    await syncService.disconnect();
    toast.show('Sync is off on this device. Your data stays here.');
  }

  // ---- change PIN
  let changingPin = $state<'off' | 'current' | 'new' | 'again'>('off');
  let pinBusy = $state(false);
  // The in-memory key cannot be re-wrapped (see toSessionKey). Checking the current PIN gives a
  // fresh copy that can, and stops someone who picks up the unlocked phone from changing the PIN.
  let rewrapKey: CryptoKey | null = null;
  let pin = $state('');
  let firstPin = $state('');
  let pinError = $state('');
  function cancelPin() {
    changingPin = 'off'; pin = ''; firstPin = ''; pinError = ''; rewrapKey = null;
  }
  async function onPin(p: string) {
    if (changingPin === 'current') {
      pinBusy = true;
      try {
        rewrapKey = (await unlockWithPin(p)).key;
        pin = ''; pinError = ''; changingPin = 'new';
      } catch {
        pin = '';
        await app.refreshVault();
        const left = MAX_PIN_TRIES - (app.vault?.failed ?? MAX_PIN_TRIES);
        pinError = left > 0
          ? `That PIN is not right. ${left} ${left === 1 ? 'try' : 'tries'} left before the Recovery Kit is needed.`
          : 'Too many wrong PINs. You will need your Recovery Kit next time the app locks.';
        if (left <= 0) app.lock();
      } finally {
        pinBusy = false;
      }
      return;
    }
    if (changingPin === 'new') { firstPin = p; pin = ''; changingPin = 'again'; return; }
    if (p !== firstPin) { pinError = "Those PINs don't match. Try again."; pin = ''; changingPin = 'new'; return; }
    if (!rewrapKey) { cancelPin(); return; }
    pinBusy = true;
    try {
      await setNewPin(rewrapKey, p);
      await app.refreshVault();
      cancelPin();
      toast.show('PIN changed.');
    } catch (err) {
      pinError = plainError(err);
      pin = '';
    } finally {
      pinBusy = false;
    }
  }
</script>

<div class="screen">
  <TopBar title="Sync and security" />

  <section class="banner">
    <Icon name="lock" size={22} stroke="#9FD8B6" />
    <span>Locked on your devices before it syncs. GitHub only stores scrambled files. Only your devices or your Recovery Kit can open them.</span>
  </section>

  {#if syncService.alarm}
    <section class="notice amber alarm" role="alert">
      <b>Sync is paused.</b>
      <span>{syncService.alarm}</span>
      <span class="small">If you restored or cleaned up the repo yourself, you can start checking again from here. If not, leave sync paused and check the repo's history on GitHub.</span>
      <button type="button" class="btn sm" onclick={() => syncService.resetAfterAlarm()}>I did this. Check again from here</button>
    </section>
  {/if}

  <h2 class="section-label">Your devices</h2>
  <section class="card list">
    {#each devices as d (d.id)}
      <div class="row dev">
        <span class="dot" class:off={!syncService.configured && d.me} aria-hidden="true"></span>
        <span class="grow"><span class="d-name">{d.name}</span><span class="xs muted">{d.sub}</span></span>
      </div>
    {/each}
    <button type="button" class="add-dev" aria-expanded={showAddDevice} onclick={() => (showAddDevice = !showAddDevice)}>+ Add a device</button>
    {#if showAddDevice}
      <div class="small steps">
        {#if !syncService.configured}
          <p>First set up sync below. Then on the other device:</p>
        {:else}
          <p>On the other device:</p>
        {/if}
        <ol>
          <li>Open this app's web address and choose <b>I already use it on another device</b>. Already using the app there? Set up sync there with the same repo, then choose <b>Use the budget in</b> that repo.</li>
          <li>Enter the repo{syncService.repoLabel ? ` (${syncService.repoLabel})` : ''} and a sync key for it.</li>
          <li>Type your Recovery Kit code, then pick a PIN for that device.</li>
        </ol>
      </div>
    {/if}
  </section>

  <h2 class="section-label">Checks</h2>
  <section class="card list">
    {#each checks as c (c.name)}
      <div class="row chk">
        <Icon name={c.ok ? 'tick' : 'warn'} size={18} stroke={c.ok ? '#1E7A4C' : '#B4530C'} weight={2.4} />
        <span class="grow">
          <span class="c-name">{c.name}<span class="sr-only">{c.ok ? ': OK' : ': needs attention'}</span></span>
          <span class="xs" class:warnsub={!c.ok} class:muted={c.ok}>{c.sub}</span>
        </span>
        {#if c.action && (!c.ok || c.name === 'Backup file')}
          <button type="button" class="link-btn" onclick={c.action.run}>{c.action.label}</button>
        {/if}
      </div>
    {/each}
  </section>

  {#if checkingKit}
    <form class="card form" onsubmit={checkKit}>
      <label class="field"><span>Type your Recovery Kit code to check it</span>
        <input class="input mono" bind:value={kitCode} onblur={() => (kitCode = normalizeRecoveryCode(kitCode))} autocomplete="off" autocapitalize="characters" spellcheck="false" />
      </label>
      <p class="error" role="alert">{kitError}</p>
      <div class="two">
        <button type="button" class="btn" onclick={() => (checkingKit = false)}>Cancel</button>
        <button type="submit" class="btn dark" disabled={kitCode.length < 20}>Check</button>
      </div>
    </form>
  {/if}

  {#if syncService.configured}
    {#if syncService.error}<p class="notice amber" role="alert">{syncService.error}</p>{/if}
    <button type="button" class="btn full" disabled={syncService.syncing} onclick={syncNow}>
      {syncService.syncing ? 'Syncing…' : 'Sync now'}
    </button>
    <p class="xs muted center">Syncing with {syncService.repoLabel}. <button type="button" class="link-btn xs" onclick={turnOff}>Turn off sync on this device</button></p>
  {:else if !showSetup}
    <button type="button" class="btn full" onclick={() => (showSetup = true)}>Set up sync</button>
  {:else}
    <form class="card form" onsubmit={setup}>
      <h2 class="h2">Set up sync</h2>
      <ol class="small steps">
        <li>On GitHub, make a new <b>private</b> repository (empty is fine). Any name, like <i>budget-data</i>.</li>
        <li>Open <a href={NEW_TOKEN_URL} target="_blank" rel="noopener noreferrer">GitHub's new token page</a>. Under <b>Repository access</b> choose <b>Only select repositories</b> and pick that repo.</li>
        <li>Under <b>Permissions</b>, press <b>Add permissions</b>, pick <b>Contents</b> and set it to <b>Read and write</b>. Nothing else is needed.</li>
        <li>Pick an expiry (a year is fine), create the token and paste it below. It stays on this device, locked with your data key.</li>
      </ol>
      <div class="form-grid">
        <label class="field"><span>Repo owner</span><input class="input" bind:value={owner} placeholder="your-username" autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
        <label class="field"><span>Repo name</span><input class="input" bind:value={repo} placeholder="budget-data" autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
      </div>
      <label class="field"><span>Sync key (token)</span><input class="input" type="password" bind:value={token} autocomplete="off" spellcheck="false" placeholder="github_pat_…" /></label>
      <label class="field"><span>Your Recovery Kit code</span>
        <input class="input mono" bind:value={code} onblur={() => (code = normalizeRecoveryCode(code))} autocomplete="off" autocapitalize="characters" spellcheck="false" />
      </label>
      <p class="xs muted">The code locks the key file in the repo, so a new device can open your budget with it. Your PIN never leaves this device.</p>
      <p class="error" role="alert">{setupError}</p>
      {#if otherBudget}
        {#if !replacing}
          <p class="small">Want this device to show that budget instead? <button type="button" class="link-btn" onclick={() => (replacing = true)}>Use the budget in {owner.trim()}/{repo.trim()}</button></p>
        {:else}
          <div class="replace stack">
            <p class="small"><b>This replaces the budget on this device</b> with the one in {owner.trim()}/{repo.trim()}. Anything only on this device is lost. Next you'll type that budget's Recovery Kit code and pick a PIN.</p>
            <div class="two">
              <button type="button" class="btn" onclick={() => (replacing = false)}>Keep this one</button>
              <button type="button" class="btn danger" disabled={busy} onclick={useRepoBudget}>Replace</button>
            </div>
          </div>
        {/if}
      {/if}
      <div class="two">
        <button type="button" class="btn" onclick={() => (showSetup = false)}>Cancel</button>
        <button type="submit" class="btn dark" disabled={busy || !owner || !repo || !token || code.length < 20}>{busy ? 'Checking…' : 'Turn on sync'}</button>
      </div>
    </form>
  {/if}

  <h2 class="section-label">This device</h2>
  <section class="card list">
    {#if changingPin === 'off'}
      <button type="button" class="row as-btn" onclick={() => { changingPin = 'current'; pin = ''; pinError = ''; }}><span class="grow">Change PIN</span><Icon name="chevron" size={16} stroke="#59616A" /></button>
    {:else}
      <div class="pin-box">
        <p class="small">{changingPin === 'current' ? 'Your current PIN' : changingPin === 'new' ? 'New PIN (8 or more digits)' : 'Type the new PIN again'}</p>
        <p class="error" role="alert">{pinError}</p>
        {#key changingPin}<PinPad bind:value={pin} disabled={pinBusy} min={changingPin === 'current' ? 6 : NEW_PIN_MIN} max={PIN_MAX} onsubmit={onPin} label={changingPin === 'current' ? 'Current PIN' : 'New PIN'} />{/key}
        <button type="button" class="btn ghost" onclick={cancelPin}>Cancel</button>
      </div>
    {/if}
    <button type="button" class="row as-btn" onclick={() => app.lock()}><span class="grow">Lock now</span><Icon name="lock" size={16} stroke="#59616A" /></button>
  </section>
</div>

<style>
  .banner { background: var(--ink); color: var(--bg, #fff); border-radius: 16px; padding: 14px 16px; display: flex; gap: 12px; align-items: flex-start; font-size: 13px; line-height: 1.45; }
  .alarm { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
  .dev { min-height: 52px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); flex: none; }
  .dot.off { background: var(--muted); }
  .d-name { font-size: 15px; font-weight: 600; }
  .add-dev { width: 100%; min-height: 46px; border: 0; background: transparent; color: var(--blue); font-size: 15px; font-weight: 600; text-align: left; padding: 0; }
  .steps { padding: 0 0 12px; line-height: 1.45; color: var(--muted2); }
  .steps ol, ol.steps { margin: 6px 0 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
  .chk { min-height: 52px; gap: 10px; }
  .c-name { font-size: 14px; font-weight: 600; }
  .warnsub { color: var(--amber-text); }
  .form { display: flex; flex-direction: column; gap: 12px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 0.04em; }
  .center { text-align: center; }
  .as-btn { width: 100%; border: 0; border-bottom: 1px solid var(--line2); background: transparent; text-align: left; padding: 0; font-size: 15px; }
  .as-btn:last-child { border-bottom: 0; }
  .pin-box { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 14px 0; border-bottom: 1px solid var(--line2); }
</style>
