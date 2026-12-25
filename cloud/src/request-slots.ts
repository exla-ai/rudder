type Waiter<Account> = { account: Account; start: () => boolean };

/** Requests in flight to homes, bounded for each account and for the whole
 * process, so one home that does not answer cannot use all the room. Each
 * request holds a size, in whatever unit the bounds are given in. */
export class RequestSlots<Account = string> {
  #total = 0;
  readonly #accounts = new Map<Account, number>();
  readonly #waiting = new Set<Waiter<Account>>();
  constructor(readonly perAccount: number, readonly total: number) {}
  #held(account: Account): number { return this.#accounts.get(account) ?? 0; }
  #add(account: Account, size: number): void {
    this.#total += size;
    const held = this.#held(account) + size;
    if (held) this.#accounts.set(account, held);
    else this.#accounts.delete(account);
  }
  /** Takes room for `size`, or null when there is none. The answer changes how
   * much is held; called with nothing, it gives all of it back. */
  take(account: Account, size = 1): ((size?: number) => void) | null {
    if (this.#held(account) + size > this.perAccount || this.#total + size > this.total) return null;
    this.#add(account, size);
    return (now = 0) => {
      this.#add(account, now - size);
      size = now;
      while (this.#startNext());
    };
  }
  /** Room goes to the waiting account that holds the least, and to the longest
   * waiting of those, so a long line of one account's never holds up another's
   * first. */
  #startNext(): boolean {
    let next: Waiter<Account> | undefined;
    for (const waiter of this.#waiting) if (!next || this.#held(waiter.account) < this.#held(next.account)) next = waiter;
    return next?.start() ?? false;
  }
  /** Like take, waiting in line until `signal` aborts. */
  wait(account: Account, size: number, signal: AbortSignal): Promise<(size?: number) => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const stop = () => { this.#waiting.delete(waiter); reject(signal.reason); };
      const start = () => {
        const hold = this.take(account, size);
        if (!hold) return false;
        this.#waiting.delete(waiter);
        signal.removeEventListener("abort", stop);
        resolve(hold);
        return true;
      };
      const waiter = { account, start };
      if (start()) return;
      this.#waiting.add(waiter);
      signal.addEventListener("abort", stop, { once: true });
    });
  }
}
