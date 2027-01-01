---
"@outlit/node": patch
---

Log a failed send started by `track()` or `identify()` instead of leaving an unhandled rejection, which ended the Node process.
