const NONE = -1;

export class CategoryForest {
  private readonly numbers = new Map<string, number>();
  private readonly parents: Int32Array;
  private readonly loopClosers = new Map<number, number>();
  private readonly splayParents: Int32Array;
  private readonly shallower: Int32Array;
  private readonly deeper: Int32Array;

  constructor(stored: ReadonlyMap<string, string | null>) {
    for (const id of stored.keys()) this.numbers.set(id, this.numbers.size);
    const empty = () => new Int32Array(this.numbers.size).fill(NONE);
    this.parents = empty();
    this.splayParents = empty();
    this.shallower = empty();
    this.deeper = empty();
    for (const [id, parent] of stored) {
      const child = this.numbers.get(id);
      const to = parent === null ? undefined : this.numbers.get(parent);
      if (child !== undefined && to !== undefined) this.attach(child, to);
    }
  }

  move(childId: string, parentId: string): boolean {
    const child = this.numbers.get(childId);
    const parent = this.numbers.get(parentId);
    if (child === undefined || parent === undefined) return false;
    const previous = this.parents[child] ?? NONE;
    if (previous === parent) return false;
    if (previous !== NONE) this.detach(child);
    if (this.top(parent) !== child) {
      this.attach(child, parent);
      return true;
    }
    if (previous !== NONE) this.attach(child, previous);
    return false;
  }

  private attach(child: number, parent: number) {
    this.parents[child] = parent;
    if (this.top(parent) === child) {
      this.loopClosers.set(child, parent);
      return;
    }
    this.expose(child);
    this.splayParents[child] = parent;
  }

  private detach(child: number) {
    this.parents[child] = NONE;
    if (this.loopClosers.delete(child)) return;
    const top = this.top(child);
    this.expose(child);
    const rest = this.shallower[child] ?? NONE;
    this.shallower[child] = NONE;
    this.splayParents[rest] = NONE;
    const closing = this.loopClosers.get(top);
    if (closing === undefined || this.top(closing) !== child) return;
    this.loopClosers.delete(top);
    this.attach(top, closing);
  }

  private top(node: number): number {
    this.expose(node);
    let top = node;
    for (let next = this.shallower[top] ?? NONE; next !== NONE; next = this.shallower[top] ?? NONE)
      top = next;
    this.splay(top);
    return top;
  }

  private expose(node: number) {
    let joined = NONE;
    for (let at = node; at !== NONE; at = this.splayParents[at] ?? NONE) {
      this.splay(at);
      this.deeper[at] = joined;
      joined = at;
    }
    this.splay(node);
  }

  private inside(node: number) {
    const up = this.splayParents[node] ?? NONE;
    return up !== NONE && (this.shallower[up] === node || this.deeper[up] === node);
  }

  private splay(node: number) {
    while (this.inside(node)) {
      const up = this.splayParents[node] ?? NONE;
      if (this.inside(up)) {
        const beyond = this.splayParents[up] ?? NONE;
        const straight = (this.shallower[beyond] === up) === (this.shallower[up] === node);
        this.rotate(straight ? up : node);
      }
      this.rotate(node);
    }
  }

  private rotate(node: number) {
    const up = this.splayParents[node] ?? NONE;
    const beyond = this.splayParents[up] ?? NONE;
    const [near, far] =
      this.shallower[up] === node ? [this.shallower, this.deeper] : [this.deeper, this.shallower];
    if (this.inside(up))
      (this.shallower[beyond] === up ? this.shallower : this.deeper)[beyond] = node;
    this.splayParents[node] = beyond;
    const moved = far[node] ?? NONE;
    near[up] = moved;
    if (moved !== NONE) this.splayParents[moved] = up;
    far[node] = up;
    this.splayParents[up] = node;
  }
}
