import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Outlit } from "../client"

const fetchMock = vi.fn()
const uuidV7Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function getLastPayload() {
  const call = fetchMock.mock.calls.at(-1)
  if (!call) {
    throw new Error("Expected fetch to be called")
  }

  const [, init] = call
  if (!init || typeof init !== "object" || !("body" in init)) {
    throw new Error("Expected fetch body")
  }

  return JSON.parse(String((init as RequestInit).body))
}

beforeEach(() => {
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, processed: 1 }),
  })
  globalThis.fetch = fetchMock as typeof fetch
})

afterEach(() => {
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

describe("Outlit", () => {
  it("defaults event delivery to the hosted Outlit ingest endpoint", async () => {
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000 })

    outlit.track({
      customerId: "cust_123",
      eventName: "account_synced",
    })

    await outlit.flush()

    expect(fetchMock).toHaveBeenCalledWith(
      "https://app.outlit.ai/api/i/v1/pk_test/events",
      expect.any(Object),
    )

    await outlit.shutdown()
  })

  it("tracks customer-only events with top-level customer attribution", async () => {
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000 })

    outlit.track({
      customerId: "cust_123",
      eventName: "account_synced",
    })

    await outlit.flush()

    const payload = getLastPayload()
    expect(payload.source).toBe("server")
    const event = payload.events[0]!
    expect(event.customerId).toBe("cust_123")
    expect(event).not.toHaveProperty("customerDomain")

    await outlit.shutdown()
  })

  it("sends server custom track events with an event uuid", async () => {
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000 })

    outlit.track({
      customerId: "cust_123",
      eventName: "account_synced",
    })

    await outlit.flush()

    const payload = getLastPayload()
    const event = payload.events[0]!
    expect(event.type).toBe("custom")
    expect(event.uuid).toMatch(uuidV7Regex)

    await outlit.shutdown()
  })

  it("identifies a user while preserving customer context", async () => {
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000 })

    outlit.identify({
      email: "user@example.com",
      userId: "usr_123",
      customerId: "cust_123",
      customerTraits: {
        plan: "pro",
      },
      traits: {
        name: "Jane Doe",
      },
    })

    await outlit.flush()

    const payload = getLastPayload()
    const event = payload.events[0]!
    expect(event.type).toBe("identify")
    expect(event.customerId).toBe("cust_123")
    expect(event).not.toHaveProperty("customerDomain")
    expect(event.customerTraits?.plan).toBe("pro")

    await outlit.shutdown()
  })

  it("shutdown waits for an in-flight flush and sends what was queued after it", async () => {
    let release: (() => void) | undefined
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, json: async () => ({ success: true, processed: 1 }) })
        }),
    )
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000 })

    outlit.track({ customerId: "cust_123", eventName: "first" })
    const inFlight = outlit.flush()
    outlit.track({ customerId: "cust_123", eventName: "second" })
    const shutdown = outlit.shutdown()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    release?.()
    await Promise.all([inFlight, shutdown])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getLastPayload().events.map((event: { eventName: string }) => event.eventName)).toEqual([
      "second",
    ])
    expect(outlit.queueSize).toBe(0)
  })

  it("logs a failed automatic send and sends its events later", async () => {
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000, maxBatchSize: 2 })

    try {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 503, text: async () => "down" })
      outlit.track({ email: "a@example.com", eventName: "first" })
      outlit.identify({ email: "a@example.com" })
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(unhandled).not.toHaveBeenCalled()
      expect(logged).toHaveBeenCalledWith("[Outlit] Flush error:", expect.any(Error))
      expect(outlit.queueSize).toBe(2)

      await outlit.shutdown()
      expect(getLastPayload().events).toHaveLength(2)
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  it("exposes only ordinary identity and tracking APIs", async () => {
    const outlit = new Outlit({ publicKey: "pk_test", flushInterval: 60_000 })

    expect(Object.keys(outlit.user)).toEqual(["identify"])
    expect("customer" in outlit).toBe(false)

    await outlit.shutdown()
  })
})
