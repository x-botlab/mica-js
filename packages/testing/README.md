# @mica-js/testing

> **状态说明（`@deprecated`）**：本包已冻结新特性演进并进入退场归档阶段，仅保留用于既有集成兼容。新的 3D 硬件与固件自动化测试请使用 `@zerobitlab/test` 与 `@zerobitlab/cli`（`zerobit test` / `zerobit show-replay`）。

面向 Mica 电路（`.sch`）与 3D 联仿场景（`.scene3d`）的无头自动化测试框架，与测试运行器无关（可搭配 Vitest 或 `node:test` 使用）。

## 核心能力

- **无头确定性仿真**：通过 `createTestbench`（2D 电路）与 `@mica-js/testing/scene-3d`（3D 场景）按虚拟时间精确步进、等待条件与复位，不依赖浏览器或墙钟休眠。
- **类型化测试工程**：配合 `mitest` CLI 与 `@mica-js/testing/vite` 插件直接导入 `.sch`，自动按器件位号与锁定清单生成强类型测试入口。
- **事件与诊断断言**：支持采集模型事件序列、读写器件方法以及检查仿真诊断快照。

## 公开入口

| 子路径                           | 用途                                            |
| -------------------------------- | ----------------------------------------------- |
| `@mica-js/testing`               | 电路无头测试台 `createTestbench` 与虚拟时间单位 |
| `@mica-js/testing/node`          | Node 本地器件包注册表加载辅助                   |
| `@mica-js/testing/vite`          | Vitest 插件 `mitest()`                          |
| `@mica-js/testing/config`        | `mitest.config.ts` 配置工具 `defineConfig`      |
| `@mica-js/testing/scene-3d`      | 3D 场景无头测试入口                             |
| `@mica-js/testing/scene-3d/node` | Node 环境下带本地包/后端支持的 3D 测试入口      |

## 用法示例

```typescript
import { expect, it } from 'vitest';
import { ms } from '@mica-js/testing';
import createTestbench from '../circuits/switch-led.sch';

it('按下开关点亮 LED', async () => {
  const bench = await createTestbench({ step: ms(0.01) });
  try {
    await bench.devices.SW1.setPressed(true);
    await bench.advanceFor(ms(1));
    expect(await bench.devices.D1.getBrightness(null)).toBeGreaterThan(0);
  } finally {
    await bench.dispose();
  }
});
```
