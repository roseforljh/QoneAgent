export type EventListener<E> = (event: E) => void;

/** Small synchronous typed bus used inside the sidecar. */
export class EventBus<E extends { type: string }> {
  private listeners = new Set<EventListener<E>>();
  private snapshot: EventListener<E>[] | null = null;

  subscribe(listener: EventListener<E>): () => void {
    this.listeners.add(listener);
    this.snapshot = null;
    return () => {
      if (this.listeners.delete(listener)) this.snapshot = null;
    };
  }

  emit(event: E): void {
    const list = this.snapshot ?? (this.snapshot = [...this.listeners]);
    for (let i = 0; i < list.length; i++) list[i]!(event);
  }
}

/** Bounded ordered journal used to resume event streams after reconnect. */
export class SequencedEventJournal<E extends { sequence: number; sessionId?: string }> {
  private events: E[] = [];
  private oldest = 0;
  private nextSequence: number;
  private hydrated: boolean;

  constructor(startSequence = 0, private capacity = 2000, private loader?: () => readonly E[]) {
    if (!Number.isInteger(capacity) || capacity < 0) throw new RangeError("Journal capacity must be a non-negative integer");
    this.nextSequence = startSequence;
    this.hydrated = !loader;
  }

  private ensureHydrated(): void {
    if (this.hydrated || !this.loader) return;
    this.hydrated = true;
    const historical = this.loader();
    if (!historical.length) return;
    if (this.events.length === 0) {
      this.restore(historical);
      return;
    }
    const merged = new Map<number, E>();
    for (const event of historical) merged.set(event.sequence, event);
    for (let i = 0; i < this.events.length; i++) {
      const event = this.events[(this.oldest + i) % this.events.length]!;
      merged.set(event.sequence, event);
    }
    this.restore([...merged.values()]);
  }

  record(factory: (sequence: number) => E, retain = true): E {
    const event = factory(this.nextSequence++);
    if (!retain) return event;
    if (this.events.length < this.capacity) this.events.push(event);
    else if (this.capacity > 0) {
      this.events[this.oldest] = event;
      this.oldest = (this.oldest + 1) % this.capacity;
    }
    return event;
  }

  replay(afterSequence = -1, sessionId?: string): E[] {
    this.ensureHydrated();
    const matches: E[] = [];
    for (let i = 0; i < this.events.length; i++) {
      const event = this.events[(this.oldest + i) % this.events.length]!;
      if (event.sequence > afterSequence && (!sessionId || event.sessionId === sessionId)) matches.push(event);
    }
    return matches;
  }

  get next(): number {
    return this.nextSequence;
  }

  restore(events: readonly E[]): void {
    this.hydrated = true;
    const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
    this.events = this.capacity > 0 ? ordered.slice(-this.capacity) : [];
    this.oldest = 0;
    const highest = ordered.at(-1)?.sequence;
    if (highest !== undefined) this.nextSequence = Math.max(this.nextSequence, highest + 1);
  }

  /** 按条件原地移除内存日志中的事件，保持其余事件顺序与 nextSequence 不变。 */
  prune(predicate: (event: E) => boolean): void {
    this.ensureHydrated();
    if (this.events.length === 0) return;
    const kept: E[] = [];
    for (let i = 0; i < this.events.length; i++) {
      const event = this.events[(this.oldest + i) % this.events.length]!;
      if (!predicate(event)) kept.push(event);
    }
    this.events = kept;
    this.oldest = 0;
  }
}
