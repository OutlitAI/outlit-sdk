---
"@outlit/tools": patch
"@outlit/cli": patch
---

Regenerate the Agent API contracts for catalog-backed Stripe SKU evidence. Customer subscription and invoice-line outputs expose `sku` and `skuSource`, including explicit unavailable evidence when the Stripe catalog cannot be read, with clarified billing-status and trial-outcome definitions.
