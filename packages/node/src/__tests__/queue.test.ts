import type { TrackerEvent } from "@outlit/core"
import { describe, expect, it, vi } from "vitest"
import { EventQueue } from "../queue"

function event(name: string): TrackerEvent {
  return { type: "custom", eventName: name } as unknown as TrackerEvent
}

function names(events: TrackerEvent[]): string[] {
  return events.map((item) => (item as unknown as { eventName: string }).eventName)
}

/** An onFlush whose sends finish only when the test releases them. */
function controlledSend() {
  const batches: string[][] = []
  const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = []
  const onFlush = vi.fn(
    (events: TrackerEvent[]) =>
      new Promise<void>((resolve, reject) => {
        batches.push(names(events))
        pending.push({ resolve, reject })
      }),
  )
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  return { batches, pending, onFlush, settle }
}

describe("EventQueue.flush", () => {
  it("a second concurrent flush resolves only after its own event is sent", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ onFlush: send.onFlush })

    queue.enqueue(event("first"))
    const first = queue.flush()
    queue.enqueue(event("second"))
    let secondDone = false
    const second = queue.flush().then(() => {
      secondDone = true
    })

    await send.settle()
    expect(send.batches).toEqual([["first"]])
    send.pending[0]?.resolve()
    await first
    await send.settle()

    expect(send.batches).toEqual([["first"], ["second"]])
    expect(secondDone).toBe(false)
    send.pending[1]?.resolve()
    await second
    expect(secondDone).toBe(true)
    expect(queue.size).toBe(0)
  })

  it("sends an event queued during an in-flight flush on the next awaited flush", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ onFlush: send.onFlush })

    queue.enqueue(event("first"))
    const first = queue.flush()
    queue.enqueue(event("during"))
    send.pending[0]?.resolve()
    await first
    expect(queue.size).toBe(1)

    const next = queue.flush()
    await send.settle()
    send.pending[1]?.resolve()
    await next

    expect(send.batches).toEqual([["first"], ["during"]])
    expect(queue.size).toBe(0)
    expect(queue.flushing).toBe(false)
  })

  it("re-queues on a retryable failure, rethrows, and does not retry within the call", async () => {
    const failure = new Error("network down")
    const onFlush = vi.fn().mockRejectedValue(failure)
    const queue = new EventQueue({ onFlush })

    queue.enqueue(event("first"))
    await expect(queue.flush()).rejects.toBe(failure)

    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(queue.size).toBe(1)
  })

  it("drops events on a non-retryable failure", async () => {
    const failure = Object.assign(new Error("bad key"), { retryable: false })
    const queue = new EventQueue({ onFlush: vi.fn().mockRejectedValue(failure) })

    queue.enqueue(event("first"))
    await expect(queue.flush()).rejects.toBe(failure)

    expect(queue.size).toBe(0)
  })

  it("a waiting flush rethrows a non-retryable failure instead of resolving", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ onFlush: send.onFlush })
    const failure = Object.assign(new Error("HTTP 401"), { retryable: false })

    queue.enqueue(event("first"))
    const failing = queue.flush()
    queue.enqueue(event("second"))
    const waiting = queue.flush()
    await send.settle()
    send.pending[0]?.reject(failure)

    await expect(failing).rejects.toBe(failure)
    await expect(waiting).rejects.toBe(failure)
    expect(send.batches).toEqual([["first"]])
  })

  it("a batch-size trigger does not wait behind, or resend after, an in-flight flush", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ maxSize: 1, onFlush: send.onFlush })

    const first = queue.enqueue(event("first")).catch((error: unknown) => error)
    await queue.enqueue(event("second"))
    await queue.enqueue(event("third"))
    expect(send.batches).toEqual([["first"]])

    send.pending[0]?.reject(new Error("timeout"))
    expect(await first).toEqual(new Error("timeout"))
    await send.settle()

    expect(send.batches).toEqual([["first"]])
    expect(queue.size).toBe(3)
  })

  it("a waiting flush resends the events another caller's failed flush put back", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ onFlush: send.onFlush })

    queue.enqueue(event("first"))
    const failing = queue.flush()
    const waiting = queue.flush()
    await send.settle()
    send.pending[0]?.reject(new Error("timeout"))
    await expect(failing).rejects.toThrow("timeout")
    await send.settle()
    send.pending[1]?.resolve()
    await waiting

    expect(send.batches).toEqual([["first"], ["first"]])
    expect(queue.size).toBe(0)
  })

  it("an event enqueued from inside onFlush waits for the in-flight send", async () => {
    const send = controlledSend()
    let queue: EventQueue
    let nested = true
    const onFlush = vi.fn((events: TrackerEvent[]) => {
      if (nested) {
        nested = false
        void queue.enqueue(event("nested"))
      }
      return send.onFlush(events)
    })
    queue = new EventQueue({ maxSize: 1, onFlush })

    const first = queue.enqueue(event("first"))
    await send.settle()

    expect(send.batches).toEqual([["first"]])
    expect(queue.flushing).toBe(true)
    expect(queue.size).toBe(1)

    send.pending[0]?.resolve()
    await first
    const rest = queue.flush()
    await send.settle()
    send.pending[1]?.resolve()
    await rest

    expect(send.batches).toEqual([["first"], ["nested"]])
    expect(queue.size).toBe(0)
    expect(queue.flushing).toBe(false)
  })
})

describe("EventQueue batching", () => {
  const many = (count: number, prefix = "e") =>
    Array.from({ length: count }, (_, index) => event(`${prefix}${index}`))
  const sizes = (batches: string[][]) => batches.map((batch) => batch.length)

  async function drain(send: ReturnType<typeof controlledSend>, promise: Promise<void>) {
    let done = false
    promise.then(
      () => {
        done = true
      },
      () => {
        done = true
      },
    )
    for (let index = 0; !done && index < 50; index++) {
      await send.settle()
      send.pending[index]?.resolve()
    }
    await promise
  }

  it("splits 250 queued events into ordered batches of at most 100, each event once", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ maxSize: 1000, onFlush: send.onFlush })
    for (const item of many(250)) await queue.enqueue(item)

    await drain(send, queue.flush())

    expect(sizes(send.batches)).toEqual([100, 100, 50])
    expect(send.batches.flat()).toEqual(names(many(250)))
    expect(queue.size).toBe(0)
  })

  it("never exceeds maxBatchSize when it is lower than 100", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ maxSize: 30, onFlush: send.onFlush })
    const first = queue.enqueue(event("hold")) // below maxSize: stays queued
    await send.settle()
    for (const item of many(70)) void queue.enqueue(item)
    send.pending[0]?.resolve()
    await first

    await drain(send, queue.flush())

    expect(send.batches.flat()).toHaveLength(71)
    for (const batch of send.batches) expect(batch.length).toBeLessThanOrEqual(30)
  })

  it("caps a maxBatchSize above 100 at 100 events per request", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ maxSize: 500, onFlush: send.onFlush })
    for (const item of many(250)) await queue.enqueue(item)

    await drain(send, queue.flush())

    expect(Math.max(...sizes(send.batches))).toBe(100)
    expect(send.batches.flat()).toEqual(names(many(250)))
  })

  it("requeues only the failed batch and later ones, ahead of newer events", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ maxSize: 1000, onFlush: send.onFlush })
    for (const item of many(250)) await queue.enqueue(item)
    const failure = new Error("503")

    const flushing = queue.flush()
    await send.settle()
    send.pending[0]?.resolve()
    await send.settle()
    send.pending[1]?.reject(failure)
    await expect(flushing).rejects.toBe(failure)

    expect(sizes(send.batches)).toEqual([100, 100])
    expect(queue.size).toBe(150)

    // Retry: the failed batch and the rest go out in order, before anything newer.
    await queue.enqueue(event("newer"))
    const retry = queue.flush()
    await drain(send, retry)
    expect(send.batches.slice(2).flat()).toEqual([...names(many(250)).slice(100), "newer"])
  })

  it("drops a rejected batch, still sends the rest, and reports the failure", async () => {
    const send = controlledSend()
    const queue = new EventQueue({ maxSize: 1000, onFlush: send.onFlush })
    for (const item of many(250)) await queue.enqueue(item)
    const rejected = Object.assign(new Error("400"), { retryable: false })

    const flushing = queue.flush()
    await send.settle()
    send.pending[0]?.reject(rejected)
    await send.settle()
    send.pending[1]?.resolve()
    await send.settle()
    send.pending[2]?.resolve()

    await expect(flushing).rejects.toBe(rejected)
    expect(sizes(send.batches)).toEqual([100, 100, 50])
    expect(queue.size).toBe(0)
  })
})
