/** Small in-memory work queue. The camera never waits for OCR or network lookups. */
type QueueEntry = { task: () => Promise<void>; started: boolean; cancelled: boolean };

export class ScanJobQueue {
  private tasks: QueueEntry[] = [];
  private active = 0;
  private closed = false;

  constructor(private readonly concurrency = 5) {}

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

  get pendingCount() { return this.tasks.length; }
  get activeCount() { return this.active; }

  private pump() {
    while (!this.closed && this.active < this.concurrency && this.tasks.length) {
      const entry = this.tasks.shift();
      if (!entry || entry.cancelled) continue;
      entry.started = true;
      this.active++;
      void entry.task().catch((error) => console.error('Achtergrondscan mislukt.', error)).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  dispose() {
    this.closed = true;
    this.tasks.forEach((entry) => { entry.cancelled = true; });
    this.tasks = [];
  }
}
