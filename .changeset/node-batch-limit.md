---
"@outlit/node": patch
---

Split flushes into requests of at most 100 events (or `maxBatchSize` when lower), so a backlog after a slow or failed send no longer produces an oversized request that the API rejects and that stops the client. A retryable failure requeues only the failed batch and the ones after it, in order.
