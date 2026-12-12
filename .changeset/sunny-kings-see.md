---
'@mica-js/compiler': patch
'@mica-js/simulator': patch
---

修复 Direct JIT 中可恢复执行体的同步调用、双向总线重载和精准边内联问题，修正 Wasm Bridge 读取引脚与锁存值时的回退行为。
