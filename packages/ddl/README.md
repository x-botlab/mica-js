# @mica-js/ddl

浏览器兼容的 Mica DDL（器件描述语言）编译前端，不依赖 Node 文件系统或语言服务器进程。

## 核心能力

- **DDL 转标准 IR**：`compileDDL(source, options?)` 解析语法并通过 `@mica-js/device-model` 校验，返回不可变 `DeviceIR`，出错时抛出结构化 `BuildError`。
- **TypeScript 类型投影**：`generateDeviceTypeScript(model, options?)` 生成器件专属的 props、通道、事件、公共内存与上下文类型声明。
- **轻量服务复用**：通过 `createDDLServices()` 暴露底层 Langium 语言服务供工具链按需集成。

## 用法示例

```typescript
import { compileDDL, generateDeviceTypeScript } from '@mica-js/ddl';

const model = await compileDDL('device Counter { state count: number = 0; }', {
  uri: 'file:///devices/counter.ddl',
});
const dts = generateDeviceTypeScript(model);
```
