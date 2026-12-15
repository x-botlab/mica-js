# @mica-js/simulator

基于[器件仿真规范](../../docs/spec/index.rst)的同步电气与器件行为仿真运行时。根入口保持 DOM 无关，可在浏览器 Worker 或 Node.js 中运行，并同时提供编辑器沙箱适配入口。

## 核心能力

- **板级协同仿真**：按整数皮秒虚拟时间（`TimePs`）推进器件模型、通道/通知调度、JIT MCU 与电阻网络求解，通过 `sync()` 向器件交付交互结果。
- **真实电阻网络**：支持显式电压参考、有限内阻驱动与多支路连接，输出节点电压、支路状态与故障诊断。
- **灵活运行模式**：支持吞吐优先或精确指令执行模式，并提供沙箱预备运行时适配器供工作台隔离运行器件。

## 公开入口

| 子路径                       | 说明                                                       |
| ---------------------------- | ---------------------------------------------------------- |
| `@mica-js/simulator`         | `createDeviceLibrary`、`createBoard`、`SimulationError` 等 |
| `@mica-js/simulator/device`  | 器件上下文、通道、批次与 JIT 接口类型                      |
| `@mica-js/simulator/model`   | 重导出共享器件 IR、Builder 与校验器                        |
| `@mica-js/simulator/ddl`     | 重导出 DDL 编译工具（根入口不加载解析器）                  |
| `@mica-js/simulator/sandbox` | 默认 Worker 仿真运行时与宿主沙箱适配                       |

## 用法示例

```typescript
import { createBoard, createDeviceLibrary } from '@mica-js/simulator';
import { compileDDL } from '@mica-js/simulator/ddl';

const model = await compileDDL('device Timer { process start { await ticks(10); } }');
const library = createDeviceLibrary([
  {
    id: 'example/Timer',
    model,
    create: () => ({ sync() {}, dispose() {} }),
  },
]);

const board = createBoard(library, {
  instances: [{ id: 'timer', type: 'example/Timer' }],
  nets: [],
});
board.runUntil(100);
board.dispose();
```
