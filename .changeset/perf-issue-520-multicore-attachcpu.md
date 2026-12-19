---
'@mica-js/simulator': patch
'@mica-js/compiler': patch
---

Fix multi-core attachCpu ping-pong clamp, blind cross-core MMIO burst aborts, stale inline `READ_PIN` external pin refresh, and ARM `SUBS+BNE` loop folding (#520, #521).
