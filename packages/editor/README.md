# @mica-js/editor

Mica 的编辑器与工作台包。**推荐主入口为 `@mica-js/editor/scene-3d`（`createScene3DWorkbench`）**，统一承接纯电气电路、MCU 固件与多体物理联仿实验台场景。

> **2D 入口冻结说明（`@deprecated`）**：`@mica-js/editor/fused`（`createWorkbench`）以及根入口 `@mica-js/editor` 的旧 2D 工厂（`createSchematicEditor`、`createCanvasEditor`）已标记为 `@deprecated` 并冻结新特性演进；源码与原有测试完整保留用于既有集成兼容，但不再作为后续演进主线。

## 3D 工作台（推荐主入口）

从 `@mica-js/editor/scene-3d` 导入 `createScene3DWorkbench(host, options)`，并按需导入 `@mica-js/editor/scene-3d/style.css`。宿主提供场景文档、锁定器件包 registry 和 `loadModule`。

### 开箱即用的内置运行时与宿主选项

- **内置运行器（默认 `startRun`）**：无需宿主手工拼装运行器即可运行仿真：
  - **纯电气路径（`document.physics === undefined`）**：内置沙箱电气运行时自动运行，**零加载 MuJoCo WASM**，支持 `step`、`simulationPacing`、`wasmShards`、`warmup`、`deviceStateProvider`、`getStartupPerformance()` 与 `observability`。
  - **物理联仿路径（`document.physics !== undefined`）**：通过 `options.physics`（`Scene3DPhysicsRuntimeOptions`）按需懒加载 `@mica-js/physics-mujoco`，同时仍保留 `options.startRun` 覆盖能力。
- **MCU 器件级调试（`workbench.debug`）**：对外暴露 `IWorkbenchDebugService`，按芯片级停驻语义工作——断点、单步与异常仅停驻目标器件实例自身（在视口与对象树显示停驻标记），仿真虚拟时间、物理刚体、音频与其余器件持续推进；支持单步、运行期同步边界读内存、寄存器检查与芯片级独立复位。
- **宿主契约对齐**：支持 `accessProvider`、`deviceVersionPolicy`（`'compatible' | 'locked'`）、`deviceStateProvider`、`saveDocument` 与 `'document.save'`、`assets`、`deviceData`、`writeDisk`、`audio`、`resolveMaxVirtualTimePs` / `onTimeLimitReached` 等完整集成能力。

### 3D / 2D 视口、批量编辑与渲染护栏

工作台在 WebGL 视口中显示器件，以毫米和角度编辑位姿，挂载后的数值相对于父节点或刚体。

- **双模式视角切换**：右下角视口控制在 3D 透视视图（默认带程序化星云、星空和淡入地平线的工程网格）与真 2D 正交俯视视图（`OrthographicCamera`，消除透视畸变，锁定 XZ 平面拖拽/放置及 1:1 极角旋转）间切换；近距离放大时旋转中心沿视线前移。
- **多选与子树编辑**：支持画布空白处拖框多选（含 `Shift` 加选）、对象树多选与批量高亮；支持子树复制 / 粘贴 / 复刻（`scene3d.copy` / `paste` / `duplicate` 及 `Ctrl/Cmd+C/V/D` 快捷键，重生成 UUID 并保留内部挂载与内部连线）、属性覆盖移除（`scene3d.removeProperty`）及批量绕 Y 轴旋转（`scene3d.rotateSelection`），均支持完整 Undo/Redo。
- **并行导线散开与低配机护栏**：无手动拐点的并行直连导线自动按器件对在水平面侧向弧形分散，提升 2D 俯视图可读性；编辑态严格按脏标记按需渲染，提供 `renderQuality`（`'high' | 'medium' | 'low'`）画质档位，并监听 `webglcontextlost` / `webglcontextrestored` 实现上下文丢失保护与恢复。

```typescript
import { createScene3DWorkbench } from '@mica-js/editor/scene-3d';
import '@mica-js/editor/scene-3d/style.css';

const workbench = await createScene3DWorkbench(host, {
  document,
  registry,
  loadModule,
  saveDocument: async (snapshot) => host.save(snapshot),
  assets,
  physics: { wasmUrl: '/assets/mujoco.wasm' }, // 仅当文档含 physics 时才按需加载
  renderQuality: 'high',
});
```

自定义地面贴图会替换网格。星空仅用于视口背景，不参与模型光照、拾取或物理仿真。
视口手柄跟随器件在场景中的位置，拖动结束后提交位姿。
顶部仿真条可在运行前预设倍速。启动后，播放控件切换为图标，暂停时高亮「继续」。左侧工具栏按当前工具展开面吸附或铺设类型。
视口工具栏、菜单、状态提示和相机预览使用随主题变化的毛玻璃背景，系统要求减少透明度时改用实色。
启动、停止和重启仿真时，视口显示与 2D 工作台共用的加载动画。宿主可通过 `getState().simulationTransition` 区分 `starting`、`stopping` 和 `restarting`，操作结束或失败后该字段恢复为 `undefined`。暂停、继续和单步保持即时反馈。
右下角视角按钮单键切换 3D 透视 / 2D 俯视，适应场景范围按钮执行一次视野自适应，跟随按钮显示选中状态。
跟随模式会停止当前编辑并暂时禁用编辑工具，仍可调整视角和控制仿真。再次点击跟随按钮退出，编辑模式回到选择工具。
视口宽度不足 360px 时，单步和重启移入「更多操作」；高度不足 380px 时，左侧保留选择、移动和当前编辑工具，其余编辑工具移入同一菜单。宿主扩展操作也从该菜单进入。
工作台按容器尺寸切换面板布局。窄屏竖向布局使用底部导航，点击打开半屏抽屉，点击或拖动顶部手柄切换半屏和展开，下拉半屏抽屉或再次点击当前导航项可关闭。横向小窗口使用覆盖式右栏，桌面使用并排右栏。两种移动布局下，选中对象不会自动弹出检查器，开始放置器件或模板时自动收起面板。

宿主负责标题、保存状态和文档操作栏。通过 `getDocument()`、`getState()` 和
`onDidChangeContent`、`onDidChangeState` 获取文档和状态，通过 `undo()`、`redo()` 执行历史操作。
`save()` 返回序列化的场景，由宿主持久化。

### 导出 3D 封面

浏览器或 CLI 的浏览器页面可将编辑态场景渲染为纯黑背景的封面，无需挂载工作台、引入 CSS 或启动仿真。
`Scene3DCoverOptions` 的文档、器件包与资源加载参数沿用 `Scene3DWorkbenchOptions`，`resolveResource` 可省略。

```ts
import { renderScene3DCover } from '@mica-js/editor/scene-3d';

const blob = await renderScene3DCover({
  document,
  registry,
  loadModule,
  resolveResource,
  width: 1200,
  height: 630,
  quality: 0.85,
});
```

宽、高和质量均可省略，默认值如上。宽高为正整数像素，质量范围为 0 至 1。
返回 `Promise<Blob>`（`image/webp`）。需要 WebGL 2 和 Canvas WebP 编码支持，编码失败时拒绝 Promise。

### 扩展点

`contributions` 与融合工作台结构一致：`containers`、`views` 和 `toolbar`，ID 使用宿主命名空间。
`views[].mount(element, context)` 返回 `Disposable`，`context.workbench` 提供命令、文档和状态。
条件表达式使用 `when`／`enablement`，可读取 `workbench.mode`、`workbench.busy`、
`document.editable`、`history.canUndo`、`history.canRedo`、`selection.count`、
`viewContainer.active`、`scene3d.tool` 和 `scene3d.placing`。

3D 命令：

| 命令                                         | 参数                                                                | 结果            |
| -------------------------------------------- | ------------------------------------------------------------------- | --------------- |
| `workbench.openContainer` / `closeContainer` | `{ id, focus? }` / —                                                | —               |
| `document.undo` / `redo`                     | —                                                                   | —               |
| `document.save`                              | —                                                                   | —               |
| `scene3d.setTool`                            | `{ tool: 'select' \| 'translate' \| 'rotate' \| 'wire' \| 'path' }` | —               |
| `scene3d.connect`                            | `{ from, to, color?, waypoints? }`，端点含实例、接插件与触点        | 导线 ID         |
| `scene3d.disconnect`                         | `{ id }`                                                            | —               |
| `scene3d.addWaypoint`                        | `{ id, positionMm, index? }`，坐标在 `from` 实例根坐标系            | —               |
| `scene3d.moveWaypoint`                       | `{ id, index, positionMm }`                                         | —               |
| `scene3d.removeWaypoint`                     | `{ id, index }`                                                     | —               |
| `scene3d.setWaypoints`                       | `{ id, waypoints }`，整组替换拐点                                   | —               |
| `scene3d.resetRoute`                         | `{ id }`，清除拐点回到自动布线                                      | —               |
| `scene3d.setCamera`                          | `{ camera: 'perspective' \| 'top' }`                                | —               |
| `scene3d.fit`                                | —                                                                   | —               |
| `scene3d.select`                             | `{ ids }`                                                           | —               |
| `scene3d.copy` / `paste` / `duplicate`       | `{ ids? }` / — / `{ ids? }`                                         | 新增 ID 列表    |
| `scene3d.rotateSelection`                    | `{ ids?, deltaDeg }`，绕世界 Y 轴批量旋转                           | —               |
| `scene3d.delete`                             | `{ ids }`，一次撤销恢复                                             | —               |
| `scene3d.placeDevice`                        | `{ lock, parent? }`                                                 | 待放置实例 ID   |
| `scene3d.placeTemplate`                      | `{ templateId, parent? }`                                           | 新增的根实例 ID |
| `scene3d.attach` / `detach`                  | `{ child, parent, localPose? }` / `{ child }`                       | —               |
| `scene3d.setPose`                            | `{ id, pose }`                                                      | —               |
| `scene3d.rename`                             | `{ instanceId, name? }`，空名称清除覆盖                             | —               |
| `scene3d.setProperty` / `removeProperty`     | `{ instanceId, key, value }` / `{ instanceId, key }`                | —               |
| `simulation.start` / `stop` / `restart`      | —                                                                   | —               |

放置类命令进入交互预览：移动光标对齐吸附面，按住 `Alt` 自由放置，点击视口确认，`Esc` 取消。
挂载器件保存相对目标的局部位姿；放置目标和挂载目标按世界、器件和刚体的层级选择。

### 接线

接线工具显示触点焊盘，悬停焊盘或导线时以屏幕空间引线卡片显示实例、接插件、触点和引脚，
卡片始终朝向用户。点击起点触点进入绘制状态：第一段沿触点出线轴随指针伸缩，此后每次左键落一个
途经点，落点与上一途经点之间按世界坐标轴补齐线段，点击目标触点完成连接；再次点击起点或按 `Esc`
取消。导线保持正交走线，拐角以小半径圆角过渡，使用带清漆高光的绝缘管体。共用焊盘的多根导线在
焊盘范围内扇出；无手工拐点的多根并行直连导线自动按器件对散开水平弯曲，便于在 2D 俯视图中区分与选中。自动布线按两端触点和障碍包围盒抬升水平段，手动路径以拐点为途经点并跳过自动避让。

点击导线选中并显示拐点手柄：沿入线轴拖动调整，双击手柄删除，双击导线插入途经点，提示条可清除
全部拐点回到自动布线，`Delete` 或提示条按钮删除整根导线。选中后每段可移动导线中点显示两根互相
垂直的箭头，按世界轴着色（X 红、Y 绿、Z 蓝）；拖动箭头沿该轴平移线段，拖拽过程中节点与线段
实时重排，相邻拐点自动伸缩，整条路径保持正交；松手后折点作为拐点写入文档。手动路径保持正交：
相邻拐点之间补齐轴向肘点，小于最小平面宽度的偏移并入相邻段，避免细碎折返。`scene3d.connect`
校验触点存在、接插件归属且两端不同；单次提交即可撤销。导线端点保存实例、接插件与触点，拐点
坐标相对 `from` 实例根坐标系。触点或接插件失效时保留原端点记录，工作台通过 `onDiagnostic` 报告
并禁止用该端点建立新连接。

### 实例名称

实例可有可选的 `name`，去除首尾空白后 1–64 个字符，在各实例间唯一。检查器顶部输入名称，
回车或失焦提交，`Esc` 还原；选中实例后按 `F2` 直接聚焦名称输入框。清空输入恢复为器件清单名称。
对象列表按 `name`、清单名称、实例 ID 依次回退，同名时显示序号后缀。复制器件和插入模板会自动追加
数字后缀避免重名。

### 预置模板

`templates` 提供展开前的场景。每份模板的根节点下恰好一个器件，其余器件经挂载归入该根器件。
确认后一次写入全部器件、挂载和接线，并为每次插入生成新的实例与导线 ID，可一步撤销。
器件包锁版本冲突时命令失败，场景保持不变。

未传 `startRun` 时使用内置电气/物理联仿运行器；也可传入自定义 `startRun` 为运行提供实例模型和清理回调。调试面板可查看接线锚点、采样方向和关节，并在运行中预览单个铰链转动。调用 `dispose()` 可释放当前场景、运行会话和渲染资源。

## 操作指南

融合电路和 3D 工作台都提供画布右下角的问号入口。工作台聚焦时按 `?` 也可以打开指南。指南按打开时的工具、选择或仿真状态定位章节；可按操作名或快捷键搜索，切换「键鼠」和「触屏」说明。在指南中按 `Esc` 先关闭指南，不取消画布上正在进行的操作。

桌面端拖动标题栏移动指南，点击图钉后可在操作画布时保持打开。竖向小屏从底部打开，轻点或上滑标题栏展开，下滑收回半屏，再下滑关闭；横向小屏从右侧打开。指南只在主动打开时显示。

接线、路径、放置、移动和扶正等章节提供 5 秒循环示意动画，可暂停、继续和重播。键鼠模式显示指针，触屏模式显示触点。系统启用「减少动态效果」时，默认停在示意帧，可手动播放。搜索时只列出匹配的操作。

3D 仿真中使用「推拽」或「扶正」时，指南定位到「推拽与扶正」。直接拖动可稳定抓取；按住 `Shift` 再拖动，或在触屏上长按 400 毫秒待蓝环变橙后拖动，可按抓取点施力。选择「扶正」后点倒下的车身或车轮即可扶正。

## 融合工作台（已废弃 / 冻结）

> **状态说明（`@deprecated`）**：`@mica-js/editor/fused` 已冻结演进，仅保留既有 2D `.sch` 场景兼容，新场景请使用 `@mica-js/editor/scene-3d`。

`@mica-js/editor/fused` 提供 React 19 工作台，直接编辑融合 `.sch` v2 文档。器件底图、逐引脚接线与动态覆盖共用实例坐标；主线程处理文档和交互，模型与 `view2d.js` 分别运行在现有 `SandboxWorker` 中。进入「运行」自动启动，切回「编辑」释放运行会话，下次运行从初态开始。暂停与继续只作为宿主 API 提供，工具条不显示相应控件：`workbench.executeCommand('simulation.pause')` 在仿真端确认后停止推进，保留模型、视图和订阅，实例音频随之暂停；`workbench.executeCommand('simulation.resume')` 在同一会话上继续。两个命令都串行于模式切换，编辑模式下拒绝，已处于目标状态时不重复操作。`getState().simulationStatus` 与 `onDidChangeState` 报告运行会话的实际状态，编辑模式下为 `undefined`。

仿真处于 `starting` 时，画布覆盖黑色半透明遮罩，背景模糊并提高饱和度，中央显示白色加载动画和「仿真启动中…」。启用减少动态效果时隐藏动画，保留遮罩和文字提示。

```typescript
import { createWorkbench } from '@mica-js/editor/fused';
import '@mica-js/editor/fused/style.css';

const workbench = await createWorkbench({
  container,
  document,
  saveDocument: async (snapshot) => host.save(snapshot),
  assetProvider,
  deviceData,
  deviceProvider,
  programs,
  accessProvider,
  viewBaseUrlTemplate: 'https://${id}.views.example.com/v1/',
  theme: {
    appearance: 'dark',
    colors: {
      accent: '#7c3aed',
      'accent.foreground': '#ffffff',
      'canvas.background': '#141821',
    },
  },
});

await workbench.save();
await workbench.dispose();
```

宿主直接传入 `FusedDocument`，自行维护项目身份和存储。`getDocument()` / `onDidChangeContent` 提供当前快照；可选的 `saveDocument(snapshot)` 完成后标记对应版本已保存，缺失时 `save()` 明确拒绝。器件 Provider 返回锁定发布版本的 `PackageFiles`，工作台校验文件清单和摘要。

「问题」面板显示诊断及其技术详情，宿主可用 `onDidReportDiagnostic` 收集诊断。工作台界面发起的操作失败时，`onDidFailOperation(({ operation, code, error }) => …)` 在操作结束后通知宿主，由宿主决定如何提示用户。工具条的「运行」「停止」「重启」分别使用 `simulation.start`、`simulation.stop`、`simulation.restart`，扩展工具条操作使用贡献项 ID。宿主直接调用 `setMode()`、`save()` 或 `executeCommand()` 时，通过返回的 Promise 处理失败。运行中进入 `faulted` 状态可通过 `onDidChangeState` 观察。

`deviceStateProvider` 可持久化指定器件的二进制运行状态。`bindings` 按器件 ID 和锁定版本选择启动属性、查询方法与变化事件。启动时优先装载 `read` 返回的映像，缺失时使用电路配置。宿主用文档作用域与状态槽键定位 `read` / `write`，写入确认后运行时才视为已保存。工作台在停止、重启和关闭时等待保存，失败后可重试。预热不访问此存储。

`assetProvider.select({ kind, formats, signal })` 打开宿主资产库 UI，返回 `{ id, name }` 或以 `undefined` 取消；`name` 包含文件扩展名。`read(id, signal)` 返回二进制，编辑器不枚举资产。普通资源仅支持 `asset` / `package`；`program` 另支持 `project`，使用 `programs.projects.select({ ...target, templateIds }, signal)` 选择项目、`resolve(id, target, signal?)` 取得程序产物。项目选择能力可省略，已有引用仍可解析；程序文件集资产使用 ZIP，校验解包后交给模型只读访问。

`deviceData` 为文档同级 `deviceData/` 目录提供 `read(path, signal?)`、`write(path, bytes)`。`disk` 属性统一引用 `{ mode: 'deviceData', path }`，放置器件时按 `maxBytes` 自动生成初始镜像（`raw` 全 `0xFF`，`fat32` 为空白 FAT32 卷），本地上传、拖入与从 `assetProvider` 选择均校验后覆写 `deviceData/` 文件；`format: 'fat32'` 支持盘内文件浏览、导入、导出、删除与格式化；运行准备按路径读取并向模型交付定长 `Uint8Array`，仿真结束等待变更镜像写回原路径。合同见 [RFC 0029](../../docs/rfc/0029-disk-properties.md)。

2D 和 3D 检查器通过可选的 `deviceData.stat(path, signal?)` 查询镜像实际大小，返回 `Promise<{ size: number }>`，单位为字节。未提供该接口或镜像尚未写入时，大小以「—」占位，不会整盘读取或用 `maxBytes` 代替实际大小。通过「镜像读写」菜单可以读取并下载当前镜像，或从本地文件、资产库写入镜像。资源详情显示路径、精确字节数和容量上限。

将文件拖到磁盘属性上会覆写整个镜像；拖到 FAT32 文件管理器内则导入当前目录。点击右上角「磁盘更多操作 → 打包并导出」可下载整盘文件的 ZIP 压缩包，保留目录结构和空目录。运行时可以浏览和导出，写入操作隐藏。删除条目和格式化需再次确认。

其他资源字段以单行显示来源图标、引用名称和默认标记，通过同行图标打开来源菜单或内存装载设置浮层；新内容读取校验成功后才提交，取消和失败保留原值。项目选择的请求包含 `templateIds`，按属性的 `templates` 顺序传递，未声明时为空数组；宿主负责模板展示与项目创建，编辑器只保存返回的项目引用。内置资源从当前器件包选择，项目可独立打开。宿主接口合同见 [RFC 0028](../../docs/rfc/0028-workbench-host-resources.md)。

`contributions.containers`、`views`、`toolbar` 为宿主扩展点，ID 使用宿主命名空间，`mica.*` 保留。视图的 `mount` 接收 DOM 容器与带取消信号的作用域，返回 Disposable。工具条按钮可以执行 `workbench.openContainer`，例如打开器件库并聚焦搜索；编辑器不要求特定的器件库角色。`when` 与 `enablement` 使用 Context Key 条件，宿主通过 `workbench.contextKeys` 注册自己的 Key；内置模式、编辑权限、撤销状态与选择 Key 由工作台维护。

`accessProvider.evaluateDocument` 分别决定编辑和运行权限，`canAddDevice` 决定能否新增指定发布版本。新增、属性修改、通用事务、粘贴、撤销重做与保存均经过文档会话授权。宿主可将包含付费器件的文档整体设为只读，并通过 `onDidChange` 通知授权变化；持久化服务仍应验证最终写入。只读文档中的面板位置调整仅保留在当前工作台会话。

器件声明的 HTML Views 在 Run 中开放。侧栏属性固定在顶部，HTML Views 支持折叠、排序、调整高度与浮动；浮动面板可拖动四条边与四个角调整尺寸，最小 180×100，键盘方向键每次调整 10px、按住 Shift 调整 40px。浮动面板的标题栏提供停靠按钮，将视图放回所属实例的侧栏。停靠切换保留同一 iframe 与同一套订阅；折叠只隐藏页面，不卸载。运行结束释放这些环境。

每个视图环境由同源的 `index.html`（可信外层页）和 `content.html`（内层沙箱）组成，与工作台跨源隔离。编辑器通过控制端口向外层提供主题、生命周期和经过验证的包资源读取，内层通过专用端口直连编辑器的器件 API。内层 bootstrap 安装 `acquireDeviceViewApi`、监听器和包资源授权后，外层写入作者文档，两层页面身份保持稳定。作者侧通过一次性的 `acquireDeviceViewApi` 使用器件 API。

包资源 Worker 每次读取时连接当前外层页，外层只为经过登记的页面客户端读取锁定包中声明的文件。视图持有资源授权，Worker 退出后可在下一次读取时重新启动。视图释放时撤销授权和模型订阅。作者文档的跳转或重新加载会报告 `view/execution-failed`。

工作台主题以计算后的颜色转发给每个环境：`--mica-*` 变量与 `color-scheme` 在任意作者脚本执行前注入内层文档根，之后主题或系统明暗变化就地更新同一文档根，不重载 frame，也不丢失作者输入、模型会话或文档历史。加载期的底色也不会白闪：加载中的视图由容器槽位绘制当前视图背景（`panel.background`，即 `--mica-panel`，同时保留既有加载提示），owner 在加载期间保持透明，frame 在作者文档写入并应用主题前保持隐藏（`visibility`，不卸载、不重建，脚本照常运行），因此浏览器为未着色子文档绘制的白色画布不会被看到；环境报告就绪后 owner 取得当前主题底色并显示 frame。这条链路由 `setTheme` / 主题中继实时重绘，所以外层模块或内层 bootstrap 被延迟时切换主题，显示的始终是最新颜色而不是首次快照。没有转发主题的独立宿主使用完整暗色默认值，示例监视器的 `body` 也使用同一 `--mica-panel`，作者样式加载前后底色一致。

部署时把构建产物 `dist/view-environment/` 中的五个文件（`index.html`、`content.html`、`environment.js`、`environment-sw.js`、`content.js`）部署到 `viewBaseUrlTemplate` 对应目录；需要 HTTPS 或开发用的 `*.localhost` 安全上下文、独立子域名及 Service Worker 支持。推荐通过 `@mica-js/editor/view-environment/*` 子路径引用（原 `@mica-js/editor/fused/view-environment/*` 保留并指向同一产物）。宿主构建从源码消费时启用 `micaSandboxPlugins()`；发布包已内联 worker 脚本与内层 bootstrap。

### 2D 与 3D 虚拟时间上限

上限是本轮仿真从零开始的整数皮秒数（`@mica-js/core` 的 `TimePs`）。`undefined` 表示不限，`timePs(0)` 表示立即停止。两种文档都按 `document.instances` 读取已放置实例，`instance.device` 是 `publisher:name`，`document.dependencies[instance.device]` 是版本锁。按实例计数时不要使用依赖表的大小。

2D 将以下选项传给 `createWorkbench`。每次开始和重启都传入当前运行文档，预热、暂停、继续和单步不重新计算。解析失败会中止启动。

```ts
import { toTimePs } from '@mica-js/core';
import type { IWorkbenchOptions } from '@mica-js/editor/fused';

const limits: Partial<IWorkbenchOptions> = {
  async resolveMaxVirtualTimePs(document) {
    return document.instances.length > 10 ? toTimePs(60, 's') : undefined;
  },
  onTimeLimitReached({ nowPs, maxVirtualTimePs }) {
    console.log('仿真已到限', nowPs, maxVirtualTimePs);
  },
};
```

3D 在 `startRun(scene, placements)` 内用本次 `scene` 计算上限，再传入 `createScene3DCosimWorkerClient`。示例中的 `workerOptions` 包含现有的 `registry`、资源解析等选项。即便本轮不限，也要向工作台透传事件，以便重启时重新调用 `startRun`。

```ts
const maxVirtualTimePs = await resolveMaxVirtualTimePs(scene);
const client = await createScene3DCosimWorkerClient(port, {
  ...workerOptions,
  document: scene,
  placements,
  maxVirtualTimePs,
});
const sub = client.onDidReachTimeLimit(({ nowPs }) => console.log('仿真已到限', nowPs));
await client.resume();
return {
  ...client,
  maxVirtualTimePs,
  async dispose() {
    sub.dispose();
    await client.dispose();
  },
};
```

工具栏显示本轮上限，达到 90% 时提示临近。最后一步只推进剩余时间，到限时停止调度、保留模型与画面，继续和单步均无法推进。宿主每轮只收到一次到限通知；3D 客户端在本轮到限后向新订阅者回放通知和最终姿态。两种工作台均可执行 `workbench.executeCommand('simulation.restart')` 重新仿真。直接复用 3D 客户端时，`await client.reset()` 清零并沿用原上限，随后 `await client.resume()`；更改上限需创建新客户端。

### 主题与颜色 Token

信息容器固定在活动栏首位。当前模式只有属性视图时，容器头部合并为“属性”及其操作，内容始终展开，保留收起整个侧栏的操作；包含器件视图时，头部显示“信息”，各视图保留自己的标题并支持折叠。最后一个展开的视图填满剩余高度，其后的折叠标题随之推到底部，保持视图顺序；空间不足时在容器内滚动。归属浮动且未打开的视图在头部显示入口。折叠、停靠和浮动均不改变可用视图的计数；属性视图固定在首位。

电源、接地端子和网络标签的符号、文字与默认偏移使用场景单位，已放置内容与幽灵预览均随画布缩放。导线预览、提交和器件移动使用共用的正交路由；端子、网标与器件放置一次后返回选择工具，Esc 取消放置且不写入文档。新建电源符号默认使用 `VCC` 网名与 `3.3 V` 电压，幽灵预览显示同一默认值；接地符号固定 `0 V` 且不保存网名。点击端子符号或网名只选择对象，点击其接线锚点才进入画线状态。拖动独立网标时连接端与名称一起移动，附着导线的折点随节点重排；命名引脚或共享节点的网标只移动名称，连接端留在原处。属性面板对选中的电压参考显示类型与连接端，并可直接修改角度、电压与网名，接地符号固定 `0 V` 且不提供电压和网名编辑；普通网标可直接修改网名；导线与连接节点显示只读身份。

工作台界面使用简体中文。工具条固定在画布左上角，模式切换位于最左侧，选中背景以胶囊滑动，并尊重系统的减少动态效果设置。宿主按钮与内置按钮共用实际宽度测量：依次使用图标与文字、仅图标、部分按钮进入“更多工具”的方式收纳；下拉菜单始终显示完整文字。编辑模式下双击器件、电源或接地符号及其网名、普通网标会选中该对象并展开属性侧栏；窄屏侧栏从顶部覆盖画布，通过向右箭头收起。

融合工作台默认使用中性暗色，以黑、白、灰区分背景、面板、操作与接线。`theme` 接受 `'dark'`、`'light'`、`'system'`，或 `{ appearance, colors }`；只有显式选择 `system` 才跟随系统主题。`colors` 按语义 Token 覆盖基础色板，覆盖值不会因系统明暗切换而丢失。

```typescript
workbench.setTheme({
  appearance: 'dark',
  colors: {
    accent: '#7c3aed',
    'accent.foreground': '#ffffff',
    'panel.background': '#23212c',
    'canvas.background': '#15131b',
    'canvas.wire': '#b6d7a8',
    'canvas.pin': '#c4b5fd',
  },
});
```

`setTheme` 即时更新画布、工具条、侧栏和浮动面板，不修改文档、撤销历史或运行会话。`getTheme` 返回当前只读配置快照。Token 名与覆盖值由 TypeScript 约束；未知 Token、空值和无效 CSS 颜色会明确报错。可使用在宿主容器可解析的 CSS 变量，例如 `var(--app-accent)`。

| Token                                           | 用途                         |
| ----------------------------------------------- | ---------------------------- |
| `workbench.background` / `workbench.foreground` | 工作台背景和主要文字         |
| `workbench.mutedForeground`                     | 次要文字和图标               |
| `panel.background`                              | 侧栏、面板标题与模式背景     |
| `border`                                        | 工具条、输入框与面板边框     |
| `accent` / `accent.foreground`                  | 主操作、活动模式及其前景     |
| `selection.background`                          | 活动项与悬停背景             |
| `focus.border`                                  | 键盘焦点                     |
| `canvas.background` / `canvas.grid`             | 画布底色和网格               |
| `canvas.foreground`                             | 引脚名、位号、网标与参考符号 |
| `canvas.wire` / `canvas.pin`                    | 接线与引脚锚点               |
| `canvas.selection`                              | 选择边框、选中接线与预览     |
| `error.foreground`                              | 故障提示                     |
| `shadow`                                        | 浮动表面的阴影颜色           |

`WorkbenchColorToken` 与 `WorkbenchThemeColors` 提供 Token 类型；`WORKBENCH_DARK_COLORS`、`WORKBENCH_LIGHT_COLORS` 和 `WORKBENCH_THEME_CSS_VARIABLES` 提供默认色板及 CSS 变量映射。器件底图与动态业务图形由器件作者绘制，工作台主题不改写这些资源；HTML 视图不同，环境会把同一组语义 Token 作为 `--mica-*` 变量注入作者文档根，作者用 `var(--mica-bg)` 之类的写法即可跟随工作台明暗。示例监视器就是这样去掉硬编码暗色的。

> **状态说明（`@deprecated`）**：`@mica-js/editor` 根入口导出的 `createSchematicEditor` 与 `createCanvasEditor` 已冻结演进，仅保留用于既有 2D 原理图/画布集成兼容；推荐改用 `@mica-js/editor/scene-3d`。

独立组合根的旧 2D 编辑器。原理图工厂提供 URI 加载、器件解析、Canvas 渲染、编辑、撤销与重做；画布工厂提供 widget 合成、布局编辑和仿真会话。两个工厂分别拥有服务容器和内部实现。

可运行的按钮、LED 与 HTML 监视器旧 2D 示例：先构建 SDK 依赖及编辑器，再运行 `pnpm --filter @mica-js/playground dev:workbench-2d`，打开 `http://127.0.0.1:5193/workbench.html`（默认 `dev:workbench` 已切换至 3D 工作台）。示例宿主提供宽度、主题、强调色和付费授权切换，以及保存、重开和器件库扩展。

## 旧 2D 原理图与画布使用（已废弃）

```ts
import '@mica-js/editor/style.css';
import {
  createSchematicEditor,
  type IDeviceLibrary,
  type IFileSystemProvider,
} from '@mica-js/editor';

export async function mount(
  container: HTMLElement,
  uri: string,
  fileSystem: IFileSystemProvider,
  deviceLibrary: IDeviceLibrary,
) {
  const editor = await createSchematicEditor({ container, uri, fileSystem, deviceLibrary });
  const subscription = editor.onDidChangeContent((document) => {
    // Integrators decide how and when to persist each committed snapshot.
    console.log(document);
  });
  return async () => {
    subscription.dispose();
    await editor.dispose();
  };
}
```

`uri` 必须为绝对 URI。工厂读取并解析文档、准备其中引用的器件、挂载视图后返回；首次加载缺失器件会拒绝创建。内置符号不请求 library。初始化失败会释放已构造的服务。可选 `readOnly` 禁止交互和命令修改，可选 `theme` 配置颜色。

内容事件在编辑、撤销、重做提交后发送快照，首次加载不发送；订阅返回 Disposable。文件系统只读，保存、序列化和修改状态由集成方维护。

命令通过类型映射约束名称、参数及返回值。修改命令使用一个参数对象，无参数命令省略第二个参数；底层文档命令保留为内部实现。

```typescript
await editor.executeCommand('schematic.setProperty', {
  symbolId,
  key: 'resistance',
  value: 1000,
});
await editor.executeCommand('schematic.setProperties', {
  symbolId,
  values: { resistance: 2200 },
  remove: ['tolerance'],
});
await editor.executeCommand('schematic.placeDevice', { deviceId: 'demo:resistor' });
await editor.executeCommand('schematic.undo');
```

`setProperties` 将整组设置及重置作为一步撤销；重置使用 `remove`，保留属性值 `null` 自身的含义。器件、导线、选择、工具及视图操作见导出的 `ISchematicCommandMap`。

文档命令按调用顺序执行。命令失败拒绝 Promise，队列继续接受后续命令。关闭后禁止执行命令，正在等待器件解析的编辑不会再提交；重复关闭返回同一个 Promise。关闭只移除编辑器自己的 DOM 和内部资源，保留宿主容器与 provider。

原理图器件拖动按细网格间距吸附（`gridSize / gridSubdivisions`，默认 5 页面单位）；预览与提交使用同一位置，未拖动的轴保持原坐标。引脚连接处分支数超过 2（包含引脚短线）时自动绘制连接圆点，使用当前预览几何，不向文档新增 junction 记录。

## 画布编辑器

`createCanvasEditor({ container, uri, fileSystem, deviceLibrary, widgetLibrary, readOnly? })` 加载一个 `.cnv` 文档，准备关联原理图、描述和资源，创建内部 sandbox 后挂载画布。门面与原理图一致：`uri`、`state`、`onDidChangeContent`、`executeCommand` 和 `dispose`。

画布支持单个 widget 选中、拖动、角点调整尺寸、任意角度旋转、删除与撤销重做。拖动选中框顶部引线末端的圆形手柄可绕 widget 中心旋转，手柄大小、引线长度和命中范围不随缩放变化。旋转保留按下时的角度偏移，拖动仅预览，松开指针提交一次可撤销的修改；Escape、失焦、指针取消、丢失捕获、外部文档修改或切换到仿真模式会取消编辑预览。旋转后仍可沿 widget 自身轴线调整尺寸并拖动位置；尺寸手柄在悬停与拖动时显示随 widget 角度变化的方向指针。仿真模式将局部坐标的交互事件交给 widget；文档编辑在编辑模式执行。只读选项禁止文档修改，仍允许仿真交互。

滚轮以指针位置为中心缩放视图，范围为 10%–800%；鼠标中键拖动或按住空格后左键拖动可平移视图。这些操作在编辑、仿真和只读模式均可用。视图变化只保留在当前编辑器实例中，不修改文档、不进入撤销历史，也不触发 `onDidChangeContent`。

| ID                                             | 参数与行为                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| `canvas.setProperty` / `canvas.removeProperty` | `{ instanceId, key, value? }`，设置或重置 widget 属性               |
| `canvas.setProperties`                         | `{ instanceId, values, remove? }`，批量设置及重置，一步撤销         |
| `canvas.setBinding`                            | `{ instanceId, port, target }`，目标为 `{ symbol, port }` 或 `null` |
| `canvas.setSchematic`                          | `{ path, bindings? }`，切换或解除关联，见下文                       |
| `canvas.addWidget` / `canvas.removeWidget`     | 添加或移除 widget                                                   |
| `canvas.setPlacement` / `canvas.setZ`          | 修改位置、尺寸、角度或绘制顺序                                      |
| `canvas.undo` / `canvas.redo`                  | 撤销或重做一个文档修改                                              |
| `canvas.setMode`                               | `{ mode: 'edit' \| 'simulation' }`；切换会重建初始运行状态          |
| `canvas.run` / `canvas.pause`                  | 开始或暂停固定步长仿真                                              |
| `canvas.step` / `canvas.reset`                 | 执行一个固定步长或重建初始运行状态                                  |
| `canvas.zoomIn` / `canvas.zoomOut`             | 以视口中心为锚点放大或缩小视图                                      |
| `canvas.fitView` / `canvas.resetView`          | 适应全部旋转边界或恢复 100% 视图                                    |

完整参数和返回值见导出的 `ICanvasCommandMap`。

可选 `voltageReferences: { VCC: 5 }` 为同名原理图网络配置固定板级电压，接地网络保持 0 V。电源标记只命名网络，电压由该选项显式提供。

Canvas Editor 自动为 Widget 音频创建并管理 `AudioContext`，无需宿主传入音频对象。`canvas.run` 恢复播放；`canvas.pause`、重置和切回编辑模式会暂停音频，单步保持静音。浏览器可能要求用户手势：建议从点击事件直接调用运行命令；自动运行被阻止时，在运行中的画布内点击或按键可再次解锁。浏览器不支持 Web Audio 时仍可使用编辑器，只是不播放声音；音频初始化或恢复错误通过 `onDidError` 报告。替换运行时或销毁编辑器会释放对应音频上下文。

工厂选项 `stepMs` 同时设置每步仿真时长与目标帧周期，单位为毫秒，默认 `20`（50 FPS）；例如 `createCanvasEditor({ ...options, stepMs: 10 })` 对应每步 10 ms、目标 100 FPS。值必须为有限正数，转换后至少为 1 ps，且不得超过运行时时间范围。单步命令也使用此步长，创建后不能动态修改。`execution` 可选 `throughput` 或 `precise`，默认沿用仿真器的 `throughput`；依赖短 GPIO 脉冲或精确扫描时序的固件可显式选用 `precise`，代价是更高的仿真耗时。

运行会话负责唯一帧调度器，默认以 20 ms 固定步长推进仿真，目标帧率为 50 FPS。调度按单调时钟的绝对时间目标对齐，扣除执行耗时；单步过慢时跳过错过的时隙，不并发、不积压补步，因此过载时仿真慢于实时。暂停时仍按该节奏刷新 widget 而不推进仿真时间。话题数据通过两个 guest 之间的直连 RPC 通道传递，editor 配置绑定，不在 UI 线程转发 payload。位置、旋转和层级只属于编辑器；改变执行输入时先建立候选会话，全部准备成功后替换旧会话。文档与历史在准备失败时保持原值。

library 的代码只在 sandbox 中执行，资源由 editor 通过只读文件系统预先读取。关闭 editor 会取消时钟、移除视图，并释放内部运行实例、RPC、bitmap 和 sandbox；外部 provider 保留宿主所有权。

内部服务通过构造参数装饰器注入，使用此包的 TypeScript 配置启用 `experimentalDecorators`。DI 容器和服务标识保留在包内，应用通过具体编辑器工厂创建实例。

## 宿主集成

- `getDocument()` 返回只读文档快照；`onDidChangeContent` 只在提交、撤销及重做后发送，拖动预览不触发。
- `getSelection()` / `setSelection()` 与 `onDidChangeSelection` 用于对象树、搜索和编辑视图联动。原理图按目标类型区分器件、导线等对象；画布目标为 `{ kind: 'widget', id }`，当前一次选择一个 widget。
- `onDidClick`、`onDidDoubleClick`、`onDidContextMenu` 携带目标（空白为 `null`）、文档坐标 `position`、CSS 客户端坐标 `clientPosition`、按钮、修饰键及编辑模式。点击导致的选中变化先通知，重复点击相同对象仍发送点击事件；拖动、尺寸调整、旋转及平移不作为点击。
- 双击沿用浏览器语义，允许此前已发送单击通知。右键事件供宿主定位菜单，仿真交互通知与 widget 运行时输入分开处理。
- `getProperties(id)` 返回属性名称、类型、有效值、默认值、覆盖值、覆盖状态及只读状态。面板在选中变化和内容变化时刷新；修改通过类型化命令提交。
- `getState()` / `onDidChangeState` 提供只读、模式和撤销重做状态；`onDidError` 提供来源及原始错误。命令失败同时拒绝 Promise，宿主可统一展示反馈。
- 事件订阅返回 Disposable，宿主卸载面板时释放订阅；编辑器关闭时释放自身订阅和事件。

```typescript
const refresh = () => {
  const selection = editor.getSelection();
  const document = editor.getDocument();
  renderObjectTree(document, selection);
};
const subscriptions = [
  editor.onDidChangeContent(refresh),
  editor.onDidChangeSelection(refresh),
  editor.onDidDoubleClick((event) => openDetails(event.target)),
  editor.onDidError(({ error }) => showError(error)),
];
refresh();
// On host unmount:
subscriptions.forEach((subscription) => subscription.dispose());
```

### 话题绑定及原理图关联

`canvas.getBindings(instanceId)` 返回 widget 端口的当前目标和器件端口候选。候选包含兼容状态及不兼容原因，编辑器在提交时重新校验方向、负载类型和投递语义。绑定目标使用器件实例 ID 与端口名，运行时负责话题路由。

```typescript
await canvas.executeCommand('canvas.setBinding', {
  instanceId,
  port: 'press',
  target: { symbol: symbolId, port: 'in' },
});
await canvas.executeCommand('canvas.setSchematic', {
  path: 'circuits/main.sch',
  bindings: 'clear',
});
await canvas.executeCommand('canvas.setSchematic', { path: null });
```

`projectRoot` 可指定项目根目录的绝对 URI，关联路径相对该根目录解析；省略时使用画布 URI 所在目录。切换默认 `bindings: 'preserve'`，保留并校验原绑定；选择 `clear` 清空全部绑定，解除关联也会清空绑定。路径、绑定、资源和候选运行时全部准备成功后提交，一步撤销恢复原关联及绑定；失败时文档与活动运行时保持原状态。只读或仿真模式下拒绝文档修改。

## Provider 契约

本包导出以下 provider 类型：

- `IFileSystemProvider` 复用只读 HostFs 的 `read(uri)`，以绝对 URI 读取完整字节内容，失败拒绝 Promise。
- `IDeviceLibrary.resolve(id)` 返回 `IDeviceDescription | undefined`。
- `IWidgetLibrary.resolve(id)` 返回 `IWidgetDescription | undefined`；它与现有 WidgetProvider 结构兼容。

`id` 是文档中的完整标识，例如 `demo:button`，不是 URI。两个 library 只提供 `resolve`；未找到返回 `undefined`，加载失败拒绝 Promise。

描述对象均为自包含的 `definition` 与 `code`，不引用外部资源：

| 描述                 | 元数据                                    | 代码约定                                         |
| -------------------- | ----------------------------------------- | ------------------------------------------------ |
| `IDeviceDescription` | `IDeviceDefinition`：SDK `DeviceMetadata` | 自包含 SDK ESM，具名导出 `model` 与同步 `create` |
| `IWidgetDescription` | 复用现有 WidgetModule 的 definition       | 自包含 ESM，默认导出现有 WidgetFactory           |

`IDeviceDefinition` 复用 `@mica-js/sdk/metadata` 的 `DeviceMetadata`。SDK 将 DDL 编译为共享器件模型，并与同步适配器打包成 `device.js`；画布会话在内部 sandbox 中装载 `model` 和 `create`，使用 `createDeviceLibrary` / `createBoard` 运行。元数据用于符号、属性与话题绑定校验，解析阶段不执行代码。字段及 JSON Schema 见 [device.json 格式](../../docs/formats/device.md)，作者构建入口见 [SDK](../sdk/README.md)。

新版 `symbol.graphics` 按声明绘制线段、折线、矩形、圆、圆弧和文本；`bounds` 用于选择区域，`symbol.pins` 指定接线锚点、方向与标签，`annotations.designator` 指定位号位置和对齐。图元坐标随器件平移和旋转，填充与描边使用编辑器主题。省略 `symbol` 时，根据顶层引脚合成符号。属性面板数据保留必填性、分组、排序和编辑器提示，枚举选项使用 `values` 与 `editor.labels`。

内部解析服务在实例范围内合并相同 ID 的并发解析并缓存成功结果；未找到和失败结果允许重试。解析只获取描述，不执行代码。已返回的描述在该实例内按稳定只读值使用；重新创建实例会重新解析。Provider 由宿主拥有，编辑器只释放自己的解析缓存。

## 开发

文档契约来自 `@mica-js/document/schematic`；历史管理、命中测试与拖动预览由本包内部持有。

测试使用依赖包的发布入口，首次在干净检出中运行前需先构建依赖。

```powershell
pnpm --filter @mica-js/editor... build
pnpm --filter @mica-js/editor typecheck
pnpm --filter @mica-js/editor test
pnpm --filter @mica-js/editor build
```
