---
'@mica-js/device-model': minor
'@mica-js/compiler': minor
'@mica-js/simulator': minor
'@mica-js/physics-mujoco': minor
---

Land P0/P1/P2 native CPU engine, cold-start, board-fusion, and 3D camera optimizations:

- `@mica-js/device-model`: memoize `validateJitFunctions`, zero-clone `buildJitFunctions` freeze, and eliminate proxy/handle/`sameIR` cold-start cliffs.
- `@mica-js/compiler`: Wasm `v128` Auto-SIMD loop vectorizer, `return_call_indirect` tail-call register passing, Tier-3 hot-leaf inlining, Shadow RAS, 4-slot PGO PIC, Flash PE `CCB_CODE_EPOCH_OFF`, generic `BurstProcessPlan`, per-instruction `sitePc` MMIO callbacks, `CCB_DEFERRED_PIN_DIRTY_OFF`, and deduplicated Wasm helper outlining for large inline MMIO fragments.
- `@mica-js/simulator`: lazy `bindModelFunctions` with `O(V+E)` shared sync library, executable SRAM per-page SMC fast-path, 4-slot per-site polymorphic MMIO IC, O(1) deferred pin flush, `ReactionStateGuard` skip-guard admission in `WasmSwitchedBridge`, `reconcileExternalPinIntents()`, adaptive multi-core quantum with leading-peer `sliceHorizon` clamp, and mid-block `setCyclePs()` abort.
- `@mica-js/physics-mujoco`: 4-wide SoA ray-packet BVH, 32×32 super-tile culling, and threshold-gated transparent WebGL2-PBO GPU camera rasterizer while preserving active-body visibility invalidation.
