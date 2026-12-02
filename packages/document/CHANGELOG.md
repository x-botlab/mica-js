# @mica-js/document

## 0.5.0

### Minor Changes

- e01a040: 支持器件 `disk` ROM 镜像属性。镜像按项目资产身份装载，仿真期间在内存中使用，读写镜像的变更由工作台在会话结束时保存至原项目文件。

## 0.4.0

### Minor Changes

- 51c4538: 提供器件注册表的兼容版本查询，并导出按 SemVer 范围和宿主 API 版本选择发行包的函数。

### Patch Changes

- Updated dependencies [51c4538]
  - @mica-js/core@0.8.0

## 0.3.0

### Minor Changes

- 99b33c1: 新增融合原理图工作台、统一器件包与程序资源 API，补齐编辑交互和实例音频，修复 Worker 热更新缓存。

## 0.2.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/core@0.7.0

## 0.1.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/core@0.6.0
