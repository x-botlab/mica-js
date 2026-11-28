# @mica-js/ddl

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
