# P5.5：Direct 融合执行、精确发布与合批联调验收报告

对应 [mica-js #467](https://github.com/x-botlab/mica-js/issues/467)，对照 [P4.3 基线](./direct-batch-cyt4bb7-report.md#p43分片普通选核与可执行-sram-发布) 与 [P5.0 成本隔离](./direct-execution-cost-report.md)。本轮在同机、独立进程交替顺序下完成宿主与真实 CYT4BB7 器件的完整联调、正确性回归与长短程验收。

## 结论与决策线判定

| 决策线                            | 口径                                            |                     P4.3 基线 |                                      P5 候选 (`7b83a168`) |     目标线 | 判定                                        |
| --------------------------------- | ----------------------------------------------- | ----------------------------: | --------------------------------------------------------: | ---------: | ------------------------------------------- |
| 首轮 64 窗（三核合批）            | `tri_core_tight`, 64 × 0.2 ms (12.8 ms)         |                      73.09 ms |                                    **47.90 ms**（−34.5%） |    ≤ 45 ms | **未达标**（差 2.90 ms；验收单次 46.71 ms） |
| 长跑后半程折算每 64 窗            | `tri_core_tight`, 5,000 窗后半程 (`w2501–5000`) |                      37.37 ms |                                    **20.51 ms**（−45.1%） |    ≤ 25 ms | **达标**（余量 4.49 ms / 18.0%）            |
| 模拟 1 秒（连续 5,000 窗）        | `tri_core_tight`, 5,000 × 0.2 ms (1,000 ms)     |                   2,976.06 ms |                                 **1,671.36 ms**（−43.8%） | ≤ 2,000 ms | **达标**（余量 328.64 ms / 16.4%）          |
| 最终实时门槛 (`mica-devices#100`) | `tri_core_tight` 总模拟时间 / 总墙钟            | 0.175× (64w) / 0.336× (5000w) | **0.267×** (64w) / **0.598×** (5000w) / **0.624×** (稳态) |     ≥ 1.0× | **未达标**                                  |

- **真实三核稳态与 1 秒长跑显著达标**：P5 将 `tri_core_tight` 5,000 窗从 2,976.06 ms 降至 1,671.36 ms（−43.8%），后半程折算每 64 窗从 37.37 ms 降至 20.51 ms（−45.1%），两项均大幅优于 #467 首轮建议线（≤ 2,000 ms、≤ 25 ms）。单核 `cm7_0_tight_250mhz`（11.64 ms，1.100×）与 `cm7_peer_wfi`（11.27 ms，1.136×）64 窗均超过 1× 实时。
- **真实三核首 64 窗仍距 45 ms 差 ~2.9 ms**：主因为前 64 窗内 V8 TurboFan 后台编译（`stepFused3`、`stepShard9/10/11`、`summarize`、`runCommitFrame`）、`S[]` 中跨越 `2^30`/`2^31` ps 的 `not a Smi` 退优化及偶发 3–4 ms GC 停顿；完整 7 项验收中 `tri_core_tight` 实测 46.71 ms（0.2740× 实时）。
- **已暴露的三项回退 / 兼容点（均已定位根因）**：
  1. `mica-devices@8ca7f6e` 的 `test/cyt4bb7/direct-batch.test.ts` 中 2 条诊断断言仍按 P4.1–P4.3 语义要求未监听、未缓存代码的 SRAM 写入触发 `publications > 0`；P5.3 精确发布已将此类空发布归零（所有状态、周期、指令、断点、SMC 功能断言 100% 通过），器件库升级 P5 时需同步更新该诊断断言。
  2. 真实板 `dual_cm7_tight` 开启合批（0 命中）时耗时从 496.58 ms 增至 573.82 ms（+15.6%，关闭合批反而快 5.9%：402.54 → 378.88 ms）：P5.1b 为带单核守卫的 `CM7_0` 指令构建了 `stepFused` 环，但该守卫在双核并发下每次均失败并退回 `N[i]`，缺少守卫持续未命中时的自动退避/卸载。
  3. 宿主微基准中，`direct-batch.mjs` 关闭/无命中变体由 130.60 ms 增至 157.60 ms（+20.7%，因 P5.3 取消 SRAM 写入后的 `commitState` 刷新与 `publishPending` 退出，单个 280 行合成 `stepShard1` 长期停留 TurboFan OSR 且 14 个提升局部变量跨越 `F.writeCode` 溢出至 784 字节栈帧）；128 入口 `active` 稳态提升 31.3%（46.59 → 32.03 ms），但首圈发现因 128 份特化 `runCommitFrame` 工厂编译增至 153.62 ms（+65.9%），且 `unmarked` 稳态因 P5.4c-1 Double 字段预热对纯 Smi 时间戳装箱增至 27.17 ms（+16.0%）。

---

## 环境与构建版本

- **机器与运行时**：Linux x64，`12th Gen Intel(R) Core(TM) i7-12700K`，Node `v24.20.0`，发布构建（`dist`），`throughput` + Direct + 默认板级融合。
- **对比基线（P4.3）**：宿主 `mica-js@8fe4a5c0`（`@mica-js/compiler` `0.15.3`、`@mica-js/simulator` `2.19.3`、`@mica-js/sdk` `0.20.3`），器件 `mica-devices@8ca7f6e81b31f2131679319a0ed3272da5f5866c`。
- **候选版本（P5）**：宿主 `perf/issue-467-p5` 分支 `7b83a168`（含 P5.1a `521d4650`、P5.1b `2a1292cd`、P5.1c/P5.2 `cbdb2108`、P5.3 `b600df63`、P5.4a/b `7d186d50`、P5.4c-1 `7b83a168`；无收益的 `coalesceStraightLineDirty` 已于 `7b83a168` 撤回），同一器件模型产物（器件仓未改动）。
- **产物 SHA-256**：
  - P4.3 `compiler/dist/index.js`：`7f49b8bf98015b2d1785ddd13d3438523f0e94cdf3cc3797d9c9bd8f789c5ec3`
  - P4.3 `simulator/dist/index.js`：`9bd6487a5578a28c375857478e1d1a1618e5af67abc4d15b034615b5a062edb5`
  - P4.3 `simulator/dist/sandbox.js`：`18da9df98b2ad6659ffa6c2dfeab7932c1e6f3f92a37b8232f5bd4967ad874a0`
  - P5 `compiler/dist/index.js`：`3f331f6e82571dd8c9bfca48d66e5e39747e197baa69cfe2faa51ff249bdbda0`
  - P5 `simulator/dist/index.js`：`b993f058bbcd95ee6923fa8903726951d22251ce3534bdc28406136fb717e2c7`
  - P5 `simulator/dist/sandbox.js`：`59cca3d5b2b8cc990abad10df8c05ba87295d06037477ad1eca21ea6ebec9a65`
  - CYT4BB7 `devices/dist/cyt4bb7/model.js`：`58c74a058c84416001902076fd0463e039272c0e16373db13b58fde9a669b95f`

双版本在宿主与器件测项中均通过结构对称的 `--import` ESM loader 解析各自 `dist` 产物，每组交替执行顺序（`A,B`、`B,A`、...）。

---

## 正确性与回归核验

| 测试套件                                             | 范围与内容                                                                                 | 结果                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `@mica-js/compiler` (`typecheck` + `test` + `build`) | Direct JIT、跨片融合、闭合环守卫、摘要优化与回退                                           | **279/279 通过**                                      |
| `@mica-js/simulator` (`test:runtime`)                | 32 个 runtime 套件：精确发布、部分写入/别名/SMC、1 ps 边界、多时钟合批、变频、观察者与断点 | **32/32 文件，335/335 通过**                          |
| `@mica-js/simulator` (`test`)                        | STM32G431 逐指令参考对照、MCU/板级融合/合批回归                                            | **281 通过，0 失败，1 跳过**（浏览器 smoke 默认跳过） |
| `@mica-js/cyt4bb7-soc` (`test`, P5 loader)           | CYT4BB7 SoC 规范与 JIT 译码/合批标记                                                       | **2/2 文件，14/14 通过**                              |
| `mica-devices` `test/cyt4bb7` (P5 loader)            | `phase1b/2/3/4/5`、`time`、`dynamic-bus`、`batch-and-pads`、`ddl-sync`、`direct-batch`     | **9/10 文件，56/58 通过**（详见下注）                 |

**关于 `test/cyt4bb7/direct-batch.test.ts` 的 2 条失败断言**：

- P4.3 基线下该文件 5/5 通过；P5 候选版中全部功能校验（状态快照与参考板逐点一致、±1 ps 切点、同刻共享 SRAM、TCPWM 定时器边界、Flash 在线改写 SMC、断点与单步、`hits > 0`、`directFallbacks` 零增量）均通过。
- 仅第 132 行（单核）与第 292 行（三核）的 `expect(after.publications).toBeGreaterThan(before.publications)`（以及紧随其后的 `reentries`）报 `expected 0 to be greater than 0`。依据 `packages/simulator/src/types.ts` 对 `DirectBatchStats.publications` / `reentries` 的公开契约，二者统计实际进入 `publishCheckpoint` 的次数；P5.3 (`b600df63`) 对无监听、无代码缓存命中、边界干净的可执行 SRAM 数据写省略了无效发布（宿主单测 `direct-batch.test.ts` 已分别覆盖监听场景 `publications > 0` 与未监听场景 `publications === 0`）。

---

## 真实 CYT4BB7 核心矩阵（同机交替 A/B）

所有运行均使用 `devices/bench/cyt4bb7/perf.test.ts`，原固件预热 0.05 ms 后在同板连续推进。各窗均通过每 0.2 ms 两颗 CM7 各 50,000 周期、CM0+ 20,000 周期校验及独立回放核对。

| 场景                                     | 对数 |   工作量（指令数） |               P4.3 中位数（范围） |                     P5 中位数（范围） |       变化 | P5 实时倍率 |
| ---------------------------------------- | ---: | -----------------: | --------------------------------: | ------------------------------------: | ---------: | ----------: |
| `tri_core_tight` 64 窗，合批开           |    5 |          7,667,646 |          73.09 ms（72.74～73.58） |          **47.90 ms**（47.59～54.97） | **−34.5%** |      0.267× |
| `tri_core_tight` 64 窗，合批关           |    3 |          7,667,646 |       485.85 ms（483.25～496.49） |       **471.78 ms**（464.78～472.61） |  **−2.9%** |      0.027× |
| `cm7_0_tight_250mhz` 64 窗，合批开       |    3 |          3,193,823 |          21.34 ms（18.75～21.53） |          **11.64 ms**（11.55～15.82） | **−45.5%** |  **1.100×** |
| `cm7_0_tight_250mhz` 64 窗，合批关       |    3 |          3,193,823 |       111.67 ms（111.17～113.18） |       **106.45 ms**（106.37～106.85） |  **−4.7%** |      0.120× |
| `tri_core_tight` 5,000 窗（1 s），合批开 |    3 |        599,034,750 | 2,976.06 ms（2,954.78～2,976.35） | **1,671.36 ms**（1,657.09～1,672.86） | **−43.8%** |      0.598× |
| 上行后半程 (`w2501–5000`) 折算每 64 窗   |    3 | 299,517,375 / 半程 |          37.37 ms（37.06～37.38） |          **20.51 ms**（20.40～20.67） | **−45.1%** |      0.624× |

**各轮原始耗时（ms）与 Direct 诊断计数**：

- `tri_core_tight` 64w 合批开：P4.3 `[73.58, 72.74, 73.16, 73.09, 72.76]`；P5 `[47.59, 49.66, 47.64, 47.90, 54.97]`。
  - Direct 诊断（64 窗合计）：P4.3 尝试 `25,154` / 命中 `14,751` / 折叠 `7,409,822` 条 / 发布 `12,362` / 重入 `12,263`；P5 尝试 `26,234` / 命中 `15,830` / 折叠 `7,404,782` 条 / 发布 `0` / 重入 `0`。两组 `directFallbacks = 0`、`directGenericInstructions = 0`。
- `tri_core_tight` 64w 合批关：P4.3 `[496.49, 485.85, 483.25]`（发布 `12,362`）；P5 `[472.61, 471.78, 464.78]`（发布 `0`）。两组回退与通用指令均为 `0`。
- `cm7_0_tight_250mhz` 64w 合批开：P4.3 `[21.34, 18.75, 21.53]`（尝试 `8,698` / 命中 `7,433` / 折叠 `3,160,408` / 发布 `6,177` / 重入 `6,177`）；P5 `[11.64, 15.82, 11.55]`（尝试 `8,698` / 命中 `7,433` / 折叠 `3,160,408` / 发布 `0` / 重入 `0`）。两组回退与通用指令均为 `0`。
- `cm7_0_tight_250mhz` 64w 合批关：P4.3 `[113.18, 111.17, 111.67]`；P5 `[106.45, 106.37, 106.85]`。
- `tri_core_tight` 5,000w 合批开：
  - 总墙钟：P4.3 `[2976.35, 2954.78, 2976.06]`；P5 `[1672.86, 1657.09, 1671.36]`。
  - 后半程每 64 窗：P4.3 `[37.37, 37.06, 37.38]`；P5 `[20.67, 20.40, 20.51]`。
  - 5,000 窗 Direct 诊断：P4.3 尝试 `1,965,813` / 命中 `1,152,478` / 折叠 `578,886,762` / 发布 `965,814` / 重入 `958,315`；P5 尝试 `2,050,159` / 命中 `1,236,826` / 折叠 `578,497,096` / 发布 `0` / 重入 `0`。两组回退与通用指令均为 `0`。

---

## 真实 CYT4BB7 全七项负载与官方验收

### 七项负载 64 窗对比（合批开 3 对交替 + 合批关 1 对对照）

| 负载                   |  模拟时间 |    指令数 |       `batch=1` P4.3 中位（范围） |             `batch=1` P5 中位（范围） |       变化 |    `batch=0` P4.3 / P5 | 合批命中（P4.3 / P5） | Direct 回退（P4.3 / P5） |
| ---------------------- | --------: | --------: | --------------------------------: | ------------------------------------: | ---------: | ---------------------: | --------------------: | -----------------------: |
| `cm7_0_tight_250mhz`   |   12.8 ms | 3,193,823 |          21.34 ms（18.75～21.53） |          **11.64 ms**（11.55～15.82） |     −45.5% |     111.67 / 106.45 ms |         7,433 / 7,433 |                    0 / 0 |
| `gpio_toggle_250mhz`   |   12.8 ms | 3,193,926 |       617.22 ms（614.56～627.73） |       **604.04 ms**（602.35～614.11） |      −2.1% |     702.11 / 698.81 ms |         6,219 / 6,219 |          36,924 / 36,924 |
| `dual_cm7_fp64_250mhz` |   12.8 ms | 5,593,223 |       528.32 ms（528.03～545.99） |           536.48 ms（528.31～551.82） |      +1.5% |     490.39 / 478.98 ms |                 0 / 0 |                    0 / 0 |
| `wfi_sleep_tcpwm_1ms`  | 32,000 ms |   352,000 | 3,494.89 ms（3,419.09～3,679.86） | **3,434.14 ms**（3,429.09～3,439.79） |      −1.7% | 3,448.01 / 3,471.45 ms |                 0 / 0 |        256,000 / 256,000 |
| `dual_cm7_tight`       |   12.8 ms | 6,387,646 |       496.58 ms（482.74～511.55） |           573.82 ms（568.85～583.07） | **+15.6%** | 402.54 / **378.88 ms** |                 0 / 0 |                    0 / 0 |
| `tri_core_tight`       |   12.8 ms | 7,667,646 |          73.09 ms（72.74～73.58） |          **47.90 ms**（47.59～54.97） |     −34.5% |     485.85 / 471.78 ms |       14,751 / 15,830 |                    0 / 0 |
| `cm7_peer_wfi`         |   12.8 ms | 3,193,823 |          14.63 ms（14.20～14.92） |          **11.27 ms**（10.22～11.83） |     −23.0% |     105.91 / 106.43 ms |         7,433 / 7,433 |                    0 / 0 |

- 其余五项 `batch=1` 原始逐轮数据（ms）：
  - `gpio_toggle_250mhz`：P4.3 `[614.56, 627.73, 617.22]`；P5 `[604.04, 614.11, 602.35]`（GPIO 边沿探针回放均一致；P4.3 发布 `6,154` → P5 发布 `0`）。
  - `dual_cm7_fp64_250mhz`：P4.3 `[528.03, 528.32, 545.99]`；P5 `[551.82, 536.48, 528.31]`（FP64 累加结果均一致；P4.3 发布 `6,224` → P5 发布 `0`）。
  - `wfi_sleep_tcpwm_1ms`：P4.3 `[3419.09, 3679.86, 3494.89]`；P5 `[3434.14, 3439.79, 3429.09]`（WFI/IRQ 计数均一致；P4.3 发布 `64,000` → P5 发布 `0`）。
  - `dual_cm7_tight`：P4.3 `[511.55, 482.74, 496.58]`；P5 `[568.85, 573.82, 583.07]`（P4.3 发布 `6,177` → P5 发布 `0`）。
  - `cm7_peer_wfi`：P4.3 `[14.63, 14.20, 14.92]`；P5 `[10.22, 11.27, 11.83]`（P4.3 发布 `6,177` → P5 发布 `0`）。
- **`dual_cm7_tight` (`batch=1`) +15.6% 原因**：仅在 `batch=1` 下，CYT4BB7 SoC 为 `CM7_0` 的 `SUBS/BNE` 添加单核守卫快路径前缀；双核同时运行时该守卫恒假，而 P5.1b 仍为双核热点指令编译了带 `guard0` 与 `fallbackIdx` 的 406/393 行 `stepFused` 环，每次命中入口均守卫失败并二次跳转至普通分片 `N[i]`。关闭合批（无单核守卫前缀）时 P5 比 P4.3 快 5.9%（402.54 → 378.88 ms）。

### 官方 `CYT4BB7_BENCH_REQUIRE_REALTIME=1` 验收单次记录（P5）

执行 `CYT4BB7_BENCH_DIRECT_BATCH=1 CYT4BB7_BENCH_REQUIRE_REALTIME=1` 全部 7 项单测均 **PASSED（7/7）**，最终 `afterAll` 门禁按预期因 `tri_core_tight` 64 窗未达 `1.0×` 实时返回 `passed: false`：

| 负载                       | 窗口数 | 总模拟时间 |       总墙钟 |                      实时倍率 |
| -------------------------- | -----: | ---------: | -----------: | ----------------------------: |
| `cm7_0_tight_250mhz`       |     64 |    12.8 ms |     17.57 ms |                       0.7283× |
| `gpio_toggle_250mhz`       |     64 |    12.8 ms |    622.65 ms |                       0.0206× |
| `dual_cm7_fp64_250mhz`     |     64 |    12.8 ms |    550.87 ms |                       0.0232× |
| `wfi_sleep_tcpwm_1ms`      |     64 |  32,000 ms |  3,448.23 ms |                       9.2801× |
| `dual_cm7_tight`           |     64 |    12.8 ms |    549.00 ms |                       0.0233× |
| `tri_core_tight`（验收项） |     64 |    12.8 ms | **46.71 ms** | **0.2740×** (`passed: false`) |
| `cm7_peer_wfi`             |     64 |    12.8 ms |      8.37 ms |                       1.5299× |

---

## 宿主基准：无命中开销、合成三核与 128 入口规模

### 1. 合成三核与无命中开销（`packages/simulator/bench/direct-batch.mjs`，3 对交替）

工作量均为三核 `[1,280,000, 3,200,000, 3,200,000]` 条等价指令、`[2,505, 6,238, 6,237]` 次存储（每段 64 × 0.2 ms）。

| 变体                             | 指标                     |         P4.3 中位数（范围） |            P5 中位数（范围） |       变化 |
| -------------------------------- | ------------------------ | --------------------------: | ---------------------------: | ---------: |
| `disabled` (64w，合批关)         | 墙钟                     | 130.60 ms（128.39～131.35） |  157.60 ms（152.13～159.33） |     +20.7% |
| `no-mark` (64w，开合批无标记)    | 墙钟                     | 131.50 ms（128.20～133.07） |  154.13 ms（152.80～156.09） |     +17.2% |
| `always-decline` (64w，摘要恒拒) | 墙钟                     | 131.27 ms（129.38～131.71） |  157.49 ms（156.82～158.59） |     +20.0% |
| `phases active 12`（合批开）     | 第 1 段 (64w)            |    28.48 ms（28.47～28.72） | **15.76 ms**（15.64～17.33） | **−44.7%** |
| `phases active 12`（合批开）     | 第 2 段 (64w)            |    15.42 ms（15.22～15.61） |    **6.36 ms**（6.30～7.77） | **−58.8%** |
| `phases active 12`（合批开）     | 后半程每段（第 7–12 段） |    12.20 ms（12.17～12.31） |    **4.71 ms**（4.67～4.73） | **−61.4%** |

- 原始逐轮数据（ms）：`disabled` P4.3 `[128.39, 131.35, 130.60]` / P5 `[157.60, 159.33, 152.13]`；`no-mark` P4.3 `[131.50, 133.07, 128.20]` / P5 `[152.80, 154.13, 156.09]`；`always-decline` P4.3 `[131.27, 131.71, 129.38]` / P5 `[156.82, 157.49, 158.59]`；`phases` 后半程每段 P4.3 `[12.17, 12.31, 12.20]` / P5 `[4.71, 4.73, 4.67]`。
- **合成三核无命中变体 +17%～+21% 根因**：在 `direct-batch-fixture.mjs` 中，三核全部装入同一个 280 行 `stepShard1` 并提升 14 个标量状态为局部变量。P5.3 移除了未监听 SRAM `F.writeCode` 前后的 `commitState` 刷新重载与 `F.publishPending = true` 退出，导致 `stepShard1` 连续运行整个 0.2 ms 窗口而停留在 TurboFan OSR 编译路径，且 14 个局部变量跨 `F.writeCode` 调用活跃（`--trace-deopt` 实测 `FP to SP delta` 由 320 字节增至 784 字节）。开启合批时 `phases active` 后半程每段反由 12.20 ms 降至 4.71 ms（2.72× 实时）。

### 2. 128 入口规模（`packages/simulator/bench/direct-batch-scale.mjs timing 128 512 10`，5 对交替）

每组均核验完成 `5,244,928` 条指令。P5 独立诊断 `diagnostics 8,32,128 512 10` 确认 8/8、32/32、128/128 入口全覆盖命中（128 入口总命中 `655,616` 次，后半程命中 `327,680` / 尝试 `655,360`，`directFallbacks = 0`）。

| 组别       | 阶段                          |         P4.3 中位数（范围） |            P5 中位数（范围） |       变化 |
| ---------- | ----------------------------- | --------------------------: | ---------------------------: | ---------: |
| `unmarked` | 首圈 discovery                | 195.61 ms（194.14～197.89） |  204.68 ms（202.95～208.17） |      +4.6% |
| `unmarked` | 首次回访 firstRevisit         |       0.43 ms（0.42～0.45） |        0.46 ms（0.44～0.49） |      +7.0% |
| `unmarked` | 后半程 5 段合计 (`laterHalf`) |    23.42 ms（23.23～23.83） |     27.17 ms（26.87～27.78） |     +16.0% |
| `unmarked` | 全程 (`totalWallMs`)          | 253.26 ms（252.62～255.23） |  288.21 ms（286.86～290.74） |     +13.8% |
| `active`   | 首圈 discovery                |    92.59 ms（91.26～95.21） |  153.62 ms（152.86～155.58） |     +65.9% |
| `active`   | 首次回访 firstRevisit         |       3.14 ms（3.12～3.34） |        3.22 ms（2.96～4.92） |      +2.5% |
| `active`   | 后半程 5 段合计 (`laterHalf`) |    46.59 ms（45.81～46.71） | **32.03 ms**（31.57～34.99） | **−31.3%** |
| `active`   | 全程 (`totalWallMs`)          | 197.00 ms（194.77～201.09） |  230.82 ms（229.57～235.95） |     +17.2% |

- 原始 5 轮 `laterHalf`（ms）：`unmarked` P4.3 `[23.83, 23.67, 23.42, 23.37, 23.23]` / P5 `[27.78, 27.17, 27.44, 27.05, 26.87]`；`active` P4.3 `[46.41, 45.81, 46.65, 46.59, 46.71]` / P5 `[31.97, 32.83, 32.03, 31.57, 34.99]`。
- **交叉替换定位**：
  - `unmarked laterHalf`：`P4.3c+P4.3s = 23.83 ms`，`P5c+P4.3s = 24.01 ms`（无回退），`P4.3c+P5s = 28.72 ms`，`P5c+P5s = 27.31 ms`。该基准全程时间戳 `< 52.5M ps`（纯 31-bit Smi），P5.4c-1 对 `BoardRuntime.time` 与 `DirectFrame.time`/`due` 的 `0.5` Double 预热使纯 Smi 路径变为 Float64。
  - `active discovery` vs `laterHalf`：128 个独立合批入口在首圈各自动态编译特化 `runCommitFrame` 工厂，使首圈发现多花 ~61 ms，但换取了稳态后半程 −31.3%（46.59 → 32.03 ms）的净提速。

---

## 复现命令

```sh
# 1. 宿主构建与回归
pnpm --filter @mica-js/compiler run typecheck && pnpm --filter @mica-js/compiler run test && pnpm --filter @mica-js/compiler run build
pnpm --filter @mica-js/simulator run typecheck && pnpm --filter @mica-js/simulator run build
pnpm --filter @mica-js/simulator run test:runtime
pnpm --filter @mica-js/simulator run test

# 2. 宿主合成三核与 128 入口规模（使用 --import 指向 P4.3 或 P5 发布构建 loader）
node packages/simulator/bench/direct-batch.mjs disabled 64
node packages/simulator/bench/direct-batch.mjs no-mark 64
node packages/simulator/bench/direct-batch.mjs always-decline 64
node packages/simulator/bench/direct-batch.mjs phases active 12
node packages/simulator/bench/direct-batch-scale.mjs timing 128 512 10
node packages/simulator/bench/direct-batch-scale.mjs diagnostics 8,32,128 512 10

# 3. 真实 CYT4BB7 器件正确性与性能验收（在 mica-devices 仓运行，通过 NODE_OPTIONS="--import <loader>" 切换 P4.3 / P5）
pnpm --filter @mica-js/cyt4bb7-soc test
pnpm --dir devices exec vitest run test/cyt4bb7

CYT4BB7_BENCH_DIRECT_BATCH=1 CYT4BB7_BENCH_WINDOWS=64 \
  CYT4BB7_BENCH_RESULTS=/tmp/cyt4bb7-p5-tri-on.jsonl \
  pnpm --dir devices exec vitest run --config vitest.perf.config.ts \
  bench/cyt4bb7/perf.test.ts -t tri_core_tight

CYT4BB7_BENCH_DIRECT_BATCH=1 CYT4BB7_BENCH_WINDOWS=5000 \
  CYT4BB7_BENCH_RESULTS=/tmp/cyt4bb7-p5-tri-5000.jsonl \
  pnpm --dir devices exec vitest run --config vitest.perf.config.ts \
  bench/cyt4bb7/perf.test.ts -t tri_core_tight

CYT4BB7_BENCH_DIRECT_BATCH=1 CYT4BB7_BENCH_REQUIRE_REALTIME=1 \
  CYT4BB7_BENCH_RESULTS=/tmp/cyt4bb7-p5-acceptance.jsonl \
  pnpm --dir devices exec vitest run --config vitest.perf.config.ts \
  bench/cyt4bb7/perf.test.ts
```
