# @mica-js/compiler

浏览器兼容的 TypeScript 编译器，将已通过 `@mica-js/device-model` 校验的器件 IR 编译为可执行 JavaScript。

## 核心能力

- **多样编译形态**：支持通用可挂起生成器（`compileBody`）、无挂起同步程序（`compileSynchronousBody`）、可恢复状态机块（`compileResumableBody`）及表达式求值器（`compileComputation`）。
- **完整源码元数据**：`compileBodyArtifact` 与 `compileComputationArtifact` 额外返回生成源码、位置映射及效果元数据。
- **零 Node 依赖**：生成的执行代码可在浏览器、Web Worker 或 Node 环境中直接运行（需宿主 CSP 允许动态编译函数）。

## 用法示例

```typescript
import { compileSynchronousBody } from '@mica-js/compiler';

const program = compileSynchronousBody(reaction.body, {
  resolveFunction: (name) => functions.get(name)?.body,
});
const runner = program?.bind(host);
runner?.(args, { previous, current, captures });
```
