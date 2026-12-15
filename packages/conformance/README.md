# @mica-js/conformance

私有 workspace 规范符合性验证框架（不对外发布），用于加载并运行仓库内按分层组织的 Markdown 测试用例（`.case.md`），验证编译器与仿真器实现是否符合行为规范。

## 公开入口

| 子路径                         | 说明                                                       |
| ------------------------------ | ---------------------------------------------------------- |
| `@mica-js/conformance`         | `loadCases`、`parseMarkdownCase`、`summarize` 等运行器 API |
| `@mica-js/conformance/adapter` | 被测适配器接口类型 `ConformanceAdapter`                    |

## 用法示例

```javascript
import { loadCases } from '@mica-js/conformance';

const cases = await loadCases(new URL('./tests/conformance/', import.meta.url));
await cases[0].run(adapter, t);
```
