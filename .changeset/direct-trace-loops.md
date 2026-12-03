---
'@mica-js/compiler': minor
'@mica-js/simulator': patch
---

Direct JIT 会在分片内复用状态值，并按实际改写范围失效代码。编译器提供可撤销的 `DirectJitSession.installTrace` 接口，供运行时在指令边界重放经过验证的执行路径。

单 MCU 吞吐模式可以合批重复轮询，CT117E-M4 的密集 LCD 写入还可以合批包含栈读写和多次 GPIO 服务调用的像素循环。运行时按实际读取分支订阅观察源，并在中断、可观察写入和调度边界交回普通执行路径。
