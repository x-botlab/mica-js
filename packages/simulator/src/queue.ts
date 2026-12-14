/**
 * Binary min-heap over parallel arrays. Every push/pop used to allocate a `{ time, order,
 * value }` record; a timed board pushes one continuation per suspension, so the flat form
 * keeps the scheduler loop allocation-free.
 */
export class EventQueue<T> {
  private readonly times: number[] = [];
  private readonly orders: number[] = [];
  private readonly values: (T | undefined)[] = [];
  private size = 0;
  private sequence = 0;
  nextTime = Infinity;
  get time(): number {
    return this.nextTime;
  }
  push(time: number, value: T): void {
    const times = this.times;
    const orders = this.orders;
    const values = this.values;
    let at = this.size++;
    const seq = this.sequence++;
    if (at === 0) {
      times[0] = time;
      orders[0] = seq;
      values[0] = value;
      this.nextTime = time;
      return;
    }
    while (at > 0) {
      const parent = (at - 1) >>> 1;
      const pt = times[parent]!;
      if (pt < time || (pt === time && orders[parent]! <= seq)) break;
      times[at] = pt;
      orders[at] = orders[parent]!;
      values[at] = values[parent];
      at = parent;
    }
    times[at] = time;
    orders[at] = seq;
    values[at] = value;
    if (at === 0) this.nextTime = time;
  }
  pop(): T {
    const values = this.values;
    const result = values[0]!;
    const last = --this.size;
    if (last <= 0) {
      this.size = 0;
      values[0] = undefined;
      this.nextTime = Infinity;
      return result;
    }
    const times = this.times;
    const orders = this.orders;
    if (last === 1) {
      const t1 = times[1]!;
      times[0] = t1;
      orders[0] = orders[1]!;
      values[0] = values[1];
      times[1] = 0;
      orders[1] = 0;
      values[1] = undefined;
      this.nextTime = t1;
      return result;
    }
    const t = times[last]!;
    const o = orders[last]!;
    const v = values[last];
    times[last] = 0;
    orders[last] = 0;
    values[last] = undefined;
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      if (left >= last) break;
      let child = left;
      let ct = times[left]!;
      let co = orders[left]!;
      const right = left + 1;
      if (right < last) {
        const rt = times[right]!;
        const ro = orders[right]!;
        if (rt < ct || (rt === ct && ro < co)) {
          child = right;
          ct = rt;
          co = ro;
        }
      }
      if (t < ct || (t === ct && o <= co)) break;
      times[at] = ct;
      orders[at] = co;
      values[at] = values[child];
      at = child;
    }
    times[at] = t;
    orders[at] = o;
    values[at] = v;
    this.nextTime = times[0]!;
    return result;
  }
  clear(): void {
    this.size = 0;
    this.values.length = 0;
    this.nextTime = Infinity;
  }
  removeIf(predicate: (value: T) => boolean): void {
    const oldSize = this.size;
    if (oldSize === 0) return;
    const times = this.times;
    const orders = this.orders;
    const values = this.values;
    let write = 0;
    for (let read = 0; read < oldSize; read++) {
      const value = values[read]!;
      if (predicate(value)) continue;
      if (write !== read) {
        times[write] = times[read]!;
        orders[write] = orders[read]!;
        values[write] = value;
      }
      write++;
    }
    if (write === oldSize) return;
    for (let i = write; i < oldSize; i++) {
      times[i] = 0;
      orders[i] = 0;
      values[i] = undefined;
    }
    this.size = write;
    if (write === 0) {
      this.nextTime = Infinity;
      return;
    }
    for (let start = (write >>> 1) - 1; start >= 0; start--) {
      let at = start;
      const t = times[at]!;
      const o = orders[at]!;
      const v = values[at];
      for (;;) {
        const left = at * 2 + 1;
        if (left >= write) break;
        let child = left;
        let ct = times[left]!;
        let co = orders[left]!;
        const right = left + 1;
        if (right < write) {
          const rt = times[right]!;
          const ro = orders[right]!;
          if (rt < ct || (rt === ct && ro < co)) {
            child = right;
            ct = rt;
            co = ro;
          }
        }
        if (t < ct || (t === ct && o <= co)) break;
        times[at] = ct;
        orders[at] = co;
        values[at] = values[child];
        at = child;
      }
      times[at] = t;
      orders[at] = o;
      values[at] = v;
    }
    this.nextTime = times[0]!;
  }
}
export class ActivationQueue<T> {
  private readonly entries: T[] = [];
  private readonly words: number[] = [];
  /**
   * Active word indices in `[0, activeCount)`. The array keeps its high-water length:
   * truncating it would right-trim the backing store on every boundary.
   */
  private readonly activeWords: number[] = [];
  private activeCount = 0;
  private pendingSlot = -1;
  get size(): number {
    return this.pendingSlot >= 0 ? 1 : this.activeCount;
  }
  register(entry: T): number {
    return this.entries.push(entry) - 1;
  }
  add(slot: number): void {
    if (this.pendingSlot === slot) return;
    if (this.pendingSlot === -1 && this.activeCount === 0) {
      this.pendingSlot = slot;
      return;
    }
    if (this.pendingSlot >= 0) {
      const pending = this.pendingSlot;
      this.pendingSlot = -1;
      const pWord = pending >>> 5;
      const pPrevious = this.words[pWord] ?? 0;
      if (pPrevious === 0) this.activeWords[this.activeCount++] = pWord;
      this.words[pWord] = pPrevious | (1 << (pending & 31));
    }
    const word = slot >>> 5;
    const previous = this.words[word] ?? 0;
    if (previous === 0) this.activeWords[this.activeCount++] = word;
    this.words[word] = previous | (1 << (slot & 31));
  }
  takeSingle(): T | undefined {
    const pending = this.pendingSlot;
    if (pending < 0) return undefined;
    this.pendingSlot = -1;
    return this.entries[pending]!;
  }
  /**
   * Visits every active entry in board order without materialising a batch. Entries added
   * by the visitor land past the visited range and survive.
   */
  drain(visit: (entry: T) => void): void {
    const pending = this.pendingSlot;
    if (pending >= 0) {
      this.pendingSlot = -1;
      visit(this.entries[pending]!);
      return;
    }
    const active = this.activeWords;
    const visited = this.activeCount;
    if (visited === 0) return;
    if (visited > 1) {
      // Word indices arrive in insertion order; a handful of words sort faster in place
      // than through a comparator call, and the stale tail must not be reordered.
      for (let index = 1; index < visited; index++) {
        const word = active[index]!;
        let position = index;
        while (position > 0 && active[position - 1]! > word) {
          active[position] = active[position - 1]!;
          position--;
        }
        active[position] = word;
      }
    }
    for (let index = 0; index < visited; index++) {
      const word = active[index]!;
      let bits = this.words[word]!;
      this.words[word] = 0;
      const base = word * 32;
      while (bits !== 0) {
        visit(this.entries[base + 31 - Math.clz32(bits & -bits)]!);
        bits &= bits - 1;
      }
    }
    if (this.activeCount === visited) this.activeCount = 0;
    else {
      // A word re-added during the drain was appended past `visited`; shift it down.
      for (let index = visited; index < this.activeCount; index++)
        active[index - visited] = active[index]!;
      this.activeCount -= visited;
    }
  }
  clear(): void {
    this.entries.length = 0;
    this.words.length = 0;
    this.activeWords.length = 0;
    this.activeCount = 0;
    this.pendingSlot = -1;
  }
}

export class Fifo<T> {
  private readonly values: (T | undefined)[] = [];
  private head = 0;
  private tail = 0;
  get length(): number {
    return this.tail - this.head;
  }
  push(value: T): void {
    // The backing array keeps its high-water length, so a push never clears elements.
    this.values[this.tail++] = value;
  }
  shift(): T {
    const value = this.values[this.head]!;
    this.values[this.head++] = undefined;
    if (this.head === this.tail) {
      this.head = 0;
      this.tail = 0;
    }
    return value;
  }
  clear(): void {
    this.values.length = 0;
    this.head = 0;
    this.tail = 0;
  }
  drain(): T[] {
    const result = this.values.slice(this.head, this.tail) as T[];
    this.clear();
    return result;
  }
  removeIf(predicate: (value: T) => boolean): void {
    if (this.head === this.tail) return;
    const values = this.values;
    let write = 0;
    for (let read = this.head; read < this.tail; read++) {
      const value = values[read]!;
      if (!predicate(value)) {
        values[write++] = value;
      }
    }
    for (let i = write; i < this.tail; i++) values[i] = undefined;
    this.head = 0;
    this.tail = write;
  }
}
