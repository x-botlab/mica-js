# @mica-js/ddl

## 0.5.1

### Patch Changes

- Updated dependencies
  - @mica-js/device-model@0.12.0

## 0.5.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/device-model@0.11.0

## 0.4.0

### Minor Changes

- b7382a1: 实现 WebAssembly 基本块多核 JIT 与 IEEE-754 浮点访存原语（#473、#480）：

  - `@mica-js/device-model`、`@mica-js/compiler`、`@mica-js/ddl`、`@mica-js/simulator`：新增 `loadF32le` / `storeF32le` / `loadF64le` / `storeF64le` 原语，并为设备模型、DDL 编译器、JS 解释器和 Wasm 编译路径补齐支持。
  - `@mica-js/sdk`、`@mica-js/simulator`、`@mica-js/compiler`：新增 `JitWasmBlockProvider` / `JitWasmBlockCoreSpec` / `wasmBlocks` / `wasmBlockJit` / `wasmBlockSelfLoop` 等基本块多核 JIT 接口，支持多核因果同步、SMC 保护与浮点访存。

### Patch Changes

- Updated dependencies [b7382a1]
  - @mica-js/device-model@0.10.0

## 0.3.6

### Patch Changes

- 支持原生组合板器件（`model.kind: 'composite'`）、`pinLevelGuard` 融合跳过、多引脚 `wasmBridge` 与 Direct JIT 热循环优化。

  - `@mica-js/document` & `@mica-js/sdk`：新增 `ModelKind = 'device' | 'composite'`、`DeviceCompositeBoard`、组合板清单校验与宿主展平计划（`buildFlattenedBoardPlan`），并透传 `wasmShards` 运行时选项。
  - `@mica-js/simulator` & `@mica-js/compiler`：支持 `pinLevelGuard` 门控同步 reaction 跳过（`fusedEdgeSkips`）、`N >= 2` 引脚 switched net 与无源上/下拉网络的 `wasmBridge` 准入，以及 Direct polling loop 诱导计数折叠与 `HotLoops`/shard 降级优化。
  - `@mica-js/editor`：运行时与协议层透传 `wasmShards` 选项并修复严格类型检查。
  - `@mica-js/ddl`：修复 `PinDecl` 选项分支的 TypeScript 判别联合类型收窄。

## 0.3.5

### Patch Changes

- Updated dependencies [dbe3937]
  - @mica-js/device-model@0.9.0

## 0.3.4

### Patch Changes

- Updated dependencies [1153f68]
  - @mica-js/device-model@0.8.0

## 0.3.3

### Patch Changes

- Updated dependencies [37fb24a]
  - @mica-js/device-model@0.7.2

## 0.3.2

### Patch Changes

- Updated dependencies [ee48660]
  - @mica-js/device-model@0.7.1

## 0.3.1

### Patch Changes

- Updated dependencies [42ac451]
  - @mica-js/device-model@0.7.0

## 0.3.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/device-model@0.6.0

## 0.2.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/device-model@0.5.0
