/** Requests in flight to homes, bounded for each account and for the whole
 * process, so one home that does not answer cannot use every slot. */
export class RequestSlots<Account = string> {
  #total = 0;
  readonly #accounts = new Map<Account, number>();
  readonly #waiting = new Set<{ account: Account; start: () => boolean }>();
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
      this.#next();
    };
  }
  /** Gives a free slot to the waiting account that holds the fewest, and to the
   * longest waiting of those, so a long line of one account's never holds up
   * another's first. */
  #next(): void {
    let next: { account: Account; start: () => boolean } | undefined;
    const held = (account: Account) => this.#accounts.get(account) ?? 0;
    for (const waiter of this.#waiting) if (!next || held(waiter.account) < held(next.account)) next = waiter;
    next?.start();
  }
  /** Takes a slot, waiting in line for one until `signal` aborts. */
  wait(account: Account, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const stop = () => { this.#waiting.delete(waiter); reject(signal.reason); };
      const start = () => {
        const release = this.take(account);
        if (!release) return false;
        this.#waiting.delete(waiter);
        signal.removeEventListener("abort", stop);
        resolve(release);
        return true;
      };
      const waiter = { account, start };
      if (start()) return;
      this.#waiting.add(waiter);
      signal.addEventListener("abort", stop, { once: true });
    });
  }
}
