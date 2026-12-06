/** Shared by the mutation journal and the status writer. */
export class PendingOutputBudget {
  #used = 0;

  constructor(readonly limit: number) {}

  replace(previous: number, next: number): boolean {
    const other = this.#used - previous;
    if (next > this.limit - other) return false;
    this.#used = other + next;
    return true;
  }

  release(bytes: number): void {
    this.#used -= bytes;
  }
}
