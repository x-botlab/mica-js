# @mica-js/device-model

Mica 统一器件模型中间表示（`DeviceIR` / `BlockIR`）、结构与语义校验器，以及类型化 Builder API。本包仅负责模型构造与静态校验，不执行仿真。

## 核心能力

- **类型化构造器**：提供 `createDeviceBuilder` 与 `createJitBlockBuilder`，用于以代码方式构造器件定义与动态指令块。
- **严格静态校验**：提供 `validateDeviceIR`、`validateBlockIR` 与 `validateBoundBlockIR`，校验类型、作用域、资源引用及效果边界，非法输入统一抛出带结构化诊断的 `BuildError`。
- **只读不可变快照**：校验结果返回深度冻结的模型快照，供编译器与仿真器安全共享。

## 用法示例

```typescript
import { createDeviceBuilder, types } from '@mica-js/device-model';

const device = createDeviceBuilder({ name: 'Counter' });
device.state({ name: 'count', type: types.number, initial: 0 });
device.start((body) => {
  body.writeState('count', body.add(body.readState('count', types.number), 1));
});
const model = device.finish();
```
