/** One source completing or timing out never delays another source's clock. */
export class CollectorClocks<T> {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Map<string, Promise<T>>();
  private stopped = false;
  private work: (node: string) => Promise<T>;
  private after: (node: string, result?: T) => Promise<void>;
  constructor(work: (node: string) => Promise<T>, after: (node: string, result?: T) => Promise<void>) {
    this.work = work;
    this.after = after;
  }
  schedule(node: string, at: Date | null) {
    clearTimeout(this.timers.get(node));
    this.timers.delete(node);
    if (this.stopped || this.running.has(node) || !at) return;
    this.timers.set(
      node,
      setTimeout(
        () => {
          this.timers.delete(node);
          void this.run(node).catch(() => undefined);
        },
        Math.max(1, at.getTime() - Date.now()),
      ),
    );
  }
  run(node: string): Promise<T> {
    const active = this.running.get(node);
    if (active) return active;
    if (this.stopped) return Promise.reject(Error('collector clocks stopped'));
    clearTimeout(this.timers.get(node));
    this.timers.delete(node);
    let result: T | undefined;
    const task = Promise.resolve()
      .then(() => this.work(node))
      .then((value) => {
        result = value;
        return value;
      })
      .finally(async () => {
        this.running.delete(node);
        if (!this.stopped) await this.after(node, result);
      });
    this.running.set(node, task);
    return task;
  }
  async stop() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled(this.running.values());
  }
}
