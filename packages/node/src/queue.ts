import { MAX_BATCH_SIZE, type TrackerEvent } from "@outlit/core"

// ============================================
// EVENT QUEUE
// ============================================

function isNonRetryableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  if (!("retryable" in error)) return false

  return (error as { retryable?: unknown }).retryable === false
}

export interface QueueOptions {
  maxSize?: number
  onFlush: (events: TrackerEvent[]) => Promise<void>
}

export class EventQueue {
  private queue: TrackerEvent[] = []
  private maxSize: number
  private batchSize: number
  private onFlush: (events: TrackerEvent[]) => Promise<void>
  private inFlight: Promise<void> | null = null

  constructor(options: QueueOptions) {
    this.maxSize = options.maxSize ?? 100
    // The ingest API takes at most MAX_BATCH_SIZE events per request, whatever maxSize says.
    this.batchSize = Math.max(1, Math.min(Math.floor(this.maxSize) || 1, MAX_BATCH_SIZE))
    this.onFlush = options.onFlush
  }

  /**
   * Add an event to the queue.
   * Triggers flush if queue reaches max size.
   */
  async enqueue(event: TrackerEvent): Promise<void> {
    this.queue.push(event)

    if (this.queue.length >= this.maxSize) {
      await this.flushIfIdle()
    }
  }

  /**
   * Flush unless a flush is already in flight. Background triggers (batch size, the interval
   * timer) use this so they never queue up behind a slow or failing send.
   */
  async flushIfIdle(): Promise<void> {
    if (this.inFlight) return
    await this.flush()
  }

  /**
   * Flush all events in the queue.
   *
   * Resolves only after the events queued before the call were sent. A flush already in flight
   * may hold some of them, or leave newer ones queued, so wait for it first, then send what
   * remains. A retryable failure there is the other caller's to report (its events are back in
   * the queue and this call sends them once); a non-retryable one is rethrown, because those
   * events are gone and later sends are refused.
   */
  async flush(): Promise<void> {
    while (this.inFlight) {
      await this.inFlight.catch((error: unknown) => {
        if (isNonRetryableError(error)) throw error
      })
    }
    if (this.queue.length === 0) return

    const events = [...this.queue]
    this.queue = []
    // Mark the send in flight before onFlush runs, so an event enqueued from inside onFlush sees
    // it instead of starting a second send.
    let settle!: { resolve: () => void; reject: (error: unknown) => void }
    const sending = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject }
    })
    this.inFlight = sending
    this.send(events).then(settle.resolve, settle.reject)

    try {
      await sending
    } finally {
      if (this.inFlight === sending) this.inFlight = null
    }
  }

  /**
   * Send events in order, at most batchSize per request. A retryable failure stops the send and
   * puts the failed batch and every later one back ahead of newer events; batches already
   * accepted are not requeued. A non-retryable batch is dropped (as before, to avoid infinite
   * retry loops), the rest still go out, and the first such error is rethrown at the end.
   */
  private async send(events: TrackerEvent[]): Promise<void> {
    let fatal: unknown
    for (let start = 0; start < events.length; start += this.batchSize) {
      try {
        await this.onFlush(events.slice(start, start + this.batchSize))
      } catch (error) {
        if (!isNonRetryableError(error)) {
          this.queue = [...events.slice(start), ...this.queue]
          throw fatal ?? error
        }
        fatal ??= error
      }
    }
    if (fatal) throw fatal
  }

  /**
   * Get the number of events in the queue.
   */
  get size(): number {
    return this.queue.length
  }

  /**
   * Check if the queue is currently flushing.
   */
  get flushing(): boolean {
    return this.inFlight !== null
  }
}
