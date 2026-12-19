<script lang="ts">
  import PinPad from '../components/PinPad.svelte';
  import Icon from '../components/Icon.svelte';
  import { app } from '../session.svelte';
  import { unlockWithPin, unlockWithRecovery, setNewPin, MAX_PIN_TRIES, NEW_PIN_MIN, PIN_MAX } from '../lib/vault';
  import { normalizeRecoveryCode } from '../../core/crypto';

  let mode = $state<'pin' | 'recovery' | 'newpin' | 'confirmpin'>(
    (app.vault?.failed ?? 0) >= MAX_PIN_TRIES ? 'recovery' : 'pin',
  );
  let pin = $state('');
  let firstPin = $state('');
  let code = $state('');
  let busy = $state(false);
  let error = $state('');
  let recoveredKey: CryptoKey | null = null;
  let failed = $state(app.vault?.failed ?? 0);

  async function finish(key: CryptoKey) {
    await app.openWith(key, app.vault!.deviceId);
    app.enter();
    if (app.resumeHash) location.hash = app.resumeHash;
  }

  async function tryPin(p: string) {
    busy = true;
    error = '';
    try {
      const { key } = await unlockWithPin(p);
      await finish(key);
    } catch (e) {
      await app.refreshVault();
      failed = app.vault?.failed ?? failed + 1;
      pin = '';
      if (failed >= MAX_PIN_TRIES) {
        mode = 'recovery';
        error = 'Too many wrong PINs. Use your Recovery Kit to get back in.';
      } else {
        const left = MAX_PIN_TRIES - failed;
        error = `${e instanceof Error ? e.message : 'Wrong PIN.'} ${left} ${left === 1 ? 'try' : 'tries'} left before the Recovery Kit is needed.`;
      }
    } finally {
      busy = false;
    }
  }

  async function tryCode(ev: SubmitEvent) {
    ev.preventDefault();
    busy = true;
    error = '';
    try {
      const { key } = await unlockWithRecovery(code);
      recoveredKey = key;
      mode = 'newpin';
      pin = '';
    } catch (e) {
      error = e instanceof Error ? e.message : 'That code did not work.';
    } finally {
      busy = false;
    }
  }

  async function newPin(p: string) {
    if (mode === 'newpin') {
      firstPin = p;
      pin = '';
      mode = 'confirmpin';
      return;
    }
    if (p !== firstPin) {
      error = "Those PINs don't match. Try again.";
      pin = '';
      firstPin = '';
      mode = 'newpin';
      return;
    }
    busy = true;
    try {
      await setNewPin(recoveredKey!, p);
      await app.refreshVault();
      await finish(recoveredKey!);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the new PIN.';
    } finally {
      busy = false;
    }
  }
</script>

<main class="screen lock">
  <div class="head">
    <span class="badge"><Icon name="lock" size={26} stroke="#1E7A4C" weight={2.2} /></span>
    {#if mode === 'pin'}
      <h1 class="h1">Enter your PIN</h1>
      <p class="muted small">Your budget is locked on this device.</p>
    {:else if mode === 'recovery'}
      <h1 class="h1">Use your Recovery Kit</h1>
      <p class="muted small">Type the code from your Recovery Kit. Dashes and spaces don't matter.</p>
    {:else if mode === 'newpin'}
      <h1 class="h1">Choose a new PIN</h1>
      <p class="muted small">At least 8 digits. You'll use it to open the app on this device.</p>
    {:else}
      <h1 class="h1">Type it again</h1>
      <p class="muted small">Just to be sure.</p>
    {/if}
  </div>

  <p class="error" role="alert" aria-live="assertive">{error}</p>

  {#if mode === 'pin'}
    <PinPad bind:value={pin} disabled={busy} max={PIN_MAX} onsubmit={tryPin} label="PIN" />
    {#if busy}<p class="muted small center" aria-live="polite">Unlocking…</p>{/if}
    <button type="button" class="btn ghost" onclick={() => { mode = 'recovery'; error = ''; }}>Use Recovery Kit</button>
  {:else if mode === 'recovery'}
    <form class="card form" onsubmit={tryCode}>
      <label class="field">
        <span>Recovery Kit code</span>
        <input
          class="input code"
          bind:value={code}
          onblur={() => (code = normalizeRecoveryCode(code))}
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
        />
      </label>
      <button class="btn dark lg" type="submit" disabled={busy || code.trim().length < 20}>{busy ? 'Checking…' : 'Unlock'}</button>
    </form>
    {#if failed < MAX_PIN_TRIES}
      <button type="button" class="btn ghost" onclick={() => { mode = 'pin'; error = ''; }}>Use my PIN instead</button>
    {/if}
  {:else}
    {#key mode}
      <PinPad bind:value={pin} disabled={busy} min={NEW_PIN_MIN} max={PIN_MAX} onsubmit={newPin} label="New PIN" />
    {/key}
  {/if}
</main>

<style>
  .lock { align-items: center; justify-content: center; gap: 18px; text-align: center; }
  .head { display: flex; flex-direction: column; align-items: center; gap: 6px; }
  .badge { width: 56px; height: 56px; border-radius: 18px; background: var(--green-tint); display: flex; align-items: center; justify-content: center; margin-bottom: 6px; }
  .error { min-height: 20px; max-width: 320px; }
  .form { width: 100%; display: flex; flex-direction: column; gap: 12px; text-align: left; }
  .code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 0.04em; font-size: 15px; }
  .center { text-align: center; }
</style>
