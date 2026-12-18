// One toast at a time, with an optional action (e.g. Undo).
export interface ToastMsg { text: string; action?: { label: string; run: () => void | Promise<void> }; }

class ToastHolder {
  current = $state<ToastMsg | null>(null);
  #timer: ReturnType<typeof setTimeout> | undefined;
  show(text: string, action?: ToastMsg['action'], ms = 5000) {
    clearTimeout(this.#timer);
    this.current = { text, action };
    this.#timer = setTimeout(() => (this.current = null), ms);
  }
  async runAction() {
    const a = this.current?.action;
    clearTimeout(this.#timer);
    this.current = null;
    await a?.run();
  }
  hide() { clearTimeout(this.#timer); this.current = null; }
}
export const toast = new ToastHolder();
