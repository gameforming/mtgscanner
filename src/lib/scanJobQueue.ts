/**
 * Bounded scan queue. Work starts in a microtask so enqueue() always returns
 * its cancellation function before the task body can read React-backed state.
 */
type QueueEntry = {
  task: () => Promise<void>;
  started: boolean;
  cancelled: boolean;
};

export class ScanJobQueue {
  private tasks: QueueEntry[] = [];
  private active = 0;
  private closed = false;

  constructor(private readonly concurrency = 5) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error('ScanJobQueue concurrency must be a positive integer.');
    }
  }

  enqueue(task: () => Promise<void>): () => void {
    const entry: QueueEntry = { task, started: false, cancelled: false };
    if (this.closed) {
      entry.cancelled = true;
      return () => undefined;
    }

    this.tasks.push(entry);
    this.pump();

    return () => {
      if (entry.started || entry.cancelled) return;
      entry.cancelled = true;
      this.tasks = this.tasks.filter((queued) => queued !== entry);
    };
  }

  get pendingCount(): number {
    return this.tasks.filter((entry) => !entry.cancelled).length;
  }

  get activeCount(): number {
    return this.active;
  }

  get concurrencyLimit(): number {
    return this.concurrency;
  }

  private pump(): void {
    while (!this.closed && this.active < this.concurrency && this.tasks.length > 0) {
      const entry = this.tasks.shift();
      if (!entry || entry.cancelled) continue;

      entry.started = true;
      this.active += 1;

      // Defer task execution so the caller can store the cancel handle and
      // synchronously update its job ref before the task checks that job.
      void Promise.resolve()
        .then(() => entry.task())
        .catch((error: unknown) => {
          console.error('Achtergrondscan mislukt.', error);
        })
        .finally(() => {
          this.active = Math.max(0, this.active - 1);
          this.pump();
        });
    }
  }

  dispose(): void {
    this.closed = true;
    this.tasks.forEach((entry) => {
      entry.cancelled = true;
    });
    this.tasks = [];
  }
}
