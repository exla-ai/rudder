/** Requests in flight to homes, bounded for each account and for the whole
 * process, so one home that does not answer cannot use every slot. */
export class RequestSlots<Account = string> {
  #total = 0;
  readonly #accounts = new Map<Account, number>();
  constructor(readonly perAccount: number, readonly total: number) {}
  /** Takes a slot and returns its release (call it once), or null when full. */
  take(account: Account): (() => void) | null {
    const held = this.#accounts.get(account) ?? 0;
    if (held >= this.perAccount || this.#total >= this.total) return null;
    this.#total++;
    this.#accounts.set(account, held + 1);
    return () => {
      this.#total--;
      const left = this.#accounts.get(account)! - 1;
      if (left) this.#accounts.set(account, left);
      else this.#accounts.delete(account);
    };
  }
}
