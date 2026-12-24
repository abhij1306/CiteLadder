export class SharedBudget {
  #remaining: number;
  #holders: number;
  readonly #share: number;
  constructor(total: number, holders: number) {
    this.#remaining = total;
    this.#holders = holders;
    this.#share = Math.floor(total / Math.max(1, holders));
  }
  allowance() {
    return this.#remaining - Math.max(0, this.#holders - 1) * this.#share;
  }
  spend(used: number) {
    this.#remaining -= used;
    this.#holders -= 1;
  }
}
