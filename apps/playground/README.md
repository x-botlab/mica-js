# @mica-js/playground

Mica 的交互式示例站点。主页面直接使用 `@mica-js/editor` 的 `createSchematicEditor` 与
`createCanvasEditor`：

- 顶部文档选择在 `runtime-demo/example.cnv`（画布）和 `runtime-demo/example.sch`（原理图）之间切换。
- 画布提供编辑/仿真模式切换，以及撤销、重做、视图缩放、适应内容、视图重置、运行、暂停、单步、复位和下载。
- 编辑模式下可拖动 widget、拖动选框角点调整尺寸；滚轮缩放视图，中键拖动或空格加左键拖动平移视图。
- 原理图提供撤销、重做和下载。
- 右侧集成面板列出文档对象并显示当前选择与属性；属性编辑统一通过 `schematic.setProperties` /
  `canvas.setProperties` 提交，可单独移除覆盖值恢复默认。画布另显示端口绑定和关联原理图，双击对象会
  打开面板并聚焦属性区。
- 下载内容来自应用侧保存的最新初始快照或 `onDidChangeContent` 快照，由 `serializeCanvas` /
  `serializeSchematic` 写出。编辑器只负责文档状态，不执行保存。

## 运行时示例

主页面消费 [playground-components](../../examples/playground-components/) 的 SDK CLI 产物，
`public/runtime-demo` 只保存示例原理图和画布，不维护器件或 Widget 的预编译副本。

电路使用固定板级 `VCC = 5 V` 和接地参考，串联 330 Ω 电阻、LED 与常开按钮，电压表并联在 LED
两端。没有独立电源器件。LED 使用 100 Ω 简化电阻负载；仅正向电流产生亮度，反向不发光，电气模型
仍允许反向电流，不模拟二极管截止或压降。按钮闭合为 1 Ω，断开为 1 GΩ；电压表输入阻抗为 10 MΩ。
电阻、LED 和按钮隐藏引脚名称；电压表仅在符号内显示 `+ / -` 极性标识。

- `demo:button.press -> demo:push-button.press`：按住闭合，松开或取消指针时断开。
- `demo:led.brightness -> demo:led-indicator.brightness`：显示正向电流对应的亮度。
- `demo:voltmeter.voltage -> demo:voltmeter.voltage`：显示 LED 两端电压。

进入仿真模式并运行后，按住按钮点亮 LED，电压表约为 1.16 V；松开后熄灭并回到约 0 V。
主线程只读取 JSON 和 JS，代码只在编辑器的 sandbox 中执行。每个组件的交付产物只有一份 JS 和一份
JSON；依赖与资源全部内联，产物不含运行时模块导入、动态导入或独立资源文件。

## SDK CLI 集成

`dev` 会先构建 SDK 及其依赖。生产构建由工作区统一按依赖顺序执行；如只构建本站，
在仓库根目录运行 `pnpm --filter @mica-js/playground... build`。

- 开发：先执行一次 `mica build`，将组件产物复制到忽略提交的 `public/components`，再启动普通 Vite
  开发服务。可传 `--host`、`--port`、`--strictPort`、`--open`。
- 更新：应用源码由 Vite 正常热更新；组件源码变更后重新运行 Playground `dev`，不自动重建组件。
- 生产：同样先构建组件并复制到 `public/components`，再由 Vite 构建应用并复制静态产物。组件构建失败时
  停止应用构建。部署后通过相同的 `/components/` 路径加载，不依赖独立组件服务。

生成目录和 DDL 类型声明均由仓库忽略，源码是唯一维护入口。

## 预置器件包

工作台演示使用 `apps/playground/fixtures/workbench/` 中提交的发布包（button、led、at89c52、
buzzer、ct117e-m4），它们由独立仓库 `x-botlab/mica-devices` 构建后拷入；本仓库不再构建
器件源码。更新器件时，从该仓库重新导出对应 `dist/` 与 `release.json` 覆盖此目录。

## 独立 2D 融合工作台（已冻结）

`pnpm --filter @mica-js/playground dev:workbench-2d` 启动的 `/workbench.html` 展示冻结保留的旧 2D 融合编辑器（默认 `dev:workbench` 已切换至 3D 工作台）。
选择轻触开关可体验内存与文件集程序属性：“更换”菜单提供资产库、项目和包内资源；
资产与项目通过宿主对话框选择，编辑器按身份读取并校验，再提交引用。宿主项目选择框可按推荐模板 ID 创建项目，
并支持打开项目及内存装载设置浏览；文件集资产使用 ZIP，项目直接提供文件集。宿主直接传入文档，保存回调写入 localStorage。
这些属性演示程序来源与快照集成，开关模型继续只模拟按键通断。

工作台页面的 Console 汇集工作台、仿真、显示和音频的日志，默认显示 `info` 及以上级别。
用 `/workbench.html?log=debug&performance=1` 打开器件包缓存日志和启动采样。运行后在 Console 输入
`console.table(fusedDemo.workbench.getStartupPerformance())`，可查看器件包实际打开与校验、模型装载、首个固定步以及到达运行状态的耗时分布。
报告最多保留最近 1024 条采样，显示成功样本的数量、P50、P95、最大值，以及失败和取消次数。
首步耗时包含仿真线程的调度与切片等待，包缓存命中只产生 `debug` 日志。

点击“89C52 示例”打开 `AT89C52 + S1 + D1 + BZ1` 电路。U1 的 `program` 默认从器件包加载
`assets/key-led-buzzer.hex`，同目录提供汇编源码；也可在属性面板选择资产或项目产物。程序装载到
8 KiB 内部 Flash，默认晶振 12 MHz，按经典 12T 机器周期执行仓库既有 8051 译码器生成的指令。
S1 将 P3.2 拉低，固件读取引脚后将 P1.0、P1.1 拉低，分别点亮 D1、使 BZ1 发声；松开后关闭。
蜂鸣器按两端实际电压触发 2 kHz 方波，按键本身只改变电气通断。进入运行模式即可交互，退出运行会释放声音。

此器件示例实现 CPU、内部 RAM、GPIO 锁存、P0 开漏和 P1–P3 的简化弱上拉，显示 DIP-40 全部引脚；
时钟由属性提供，复位由运行时重建实例。定时器、串口、中断、外部总线及外部复位输入尚未建模，
访问相应 SFR、外部存储器指令或 RETI 会明确报错。它用于验证 GPIO 固件闭环，完整外围外设可继续复用并适配既有内核。

点击「CT117E-M4 LCD 演示」或直接打开
`http://127.0.0.1:5193/workbench.html?demo=ct117e-m4`，再点击工作台的运行按钮。示例只放置
一个融合板实例，以 80 MHz 运行 [`HAL_06_LCD.hex`](fixtures/workbench/firmware/HAL_06_LCD.hex)；
LCD 初始化后清为蓝底，依次显示白色十字、矩形、圆和 `Hello,world.`，最后停在十条色带。
退出仿真后再次运行可重播。按键和电位器仍可操作，但这份固件不是板载 I/O 演示。

使用 `node apps/playground/scripts/workbench.mjs dev /绝对路径/boards/ct107d/dist` 装载本地 CT107D 构建包，
打开 `/workbench.html?demo=ct107d`，从属性面板装入会读写 EEPROM 的固件。演示把文档同级的
`deviceData/` 目录映射到浏览器 `localStorage`：仿真结束时按路径写回 `U4_EEPROM.bin`，关闭页面后
重新打开同一地址即可恢复。CT117E-M4 演示同样绑定 `U2_EEPROM.bin`。检查器显示镜像的实际大小，点击「资源详情」查看路径、字节数和容量上限。

打开 `/workbench.html?demo=sd-card` 可查看预选的 SD 存储卡。36 MiB FAT32 镜像带有示例目录和文件，点击属性中的文件夹图标即可管理。镜像仅保存在内存中，刷新页面恢复示例内容。

测量冷启动时，请在可见的前台浏览器窗口运行。使用 Playwright 自动化时，移除其默认添加的
`--disable-renderer-backgrounding`、`--disable-background-timer-throttling` 和
`--disable-backgrounding-occluded-windows`，以使用浏览器的默认调度策略。

`dev:workbench-2d` 和 `build:workbench-2d` 会把预置器件包与固件发布到
`public/components/workbench/`。首次运行前先
构建 SDK 和编辑器环境：`pnpm --filter @mica-js/editor... build`。

编辑态可拖动导线中的某一段，邻接折点随动、连接锚点保持不变；空格将幽灵预览或选中的器件、电源和接地符号顺时针旋转 90°，中键拖动画布。位号、独立网标和符号内嵌网名可独立拖动，位置随文档保存；电源和接地符号用虚线框选中，可旋转或删除。单击尚未连接导线的引脚或端子自动开始画线，已连接时保持选择，手动接线工具仍可追加连接；拖开附着引脚的端子会创建独立锚点和连接导线，后续拖动保持连接。内容修改支持撤销、重做，运行态和只读态保持锁定。

`device-demo.html` 仍作为独立入口保留，展示 `public/device-demo` 中的元数据符号与原理图编辑，不启动
仿真。

## 3D 工作台示例（默认工作台入口）

构建 SDK 后执行 `pnpm --filter @mica-js/playground dev:workbench`（或 `dev:scene-3d`），打开
`http://127.0.0.1:5194/scene-3d.html`。示例宿主直接使用 `@mica-js/editor/scene-3d` 内置运行器（无需手工拼装 `startRun`），顶部下拉框可快速切换三类典型场景：

1. **纯电气电路（零 MuJoCo 启动）**：默认场景与 [`?demo=stm32f103`](http://127.0.0.1:5194/scene-3d.html?demo=stm32f103) 无 `physics` 配置，运行期走内置沙箱电气运行时，不加载 `mujoco.wasm`。
2. **MCU 器件级断点调试（物理联仿）**：[`?demo=mcu-debug`](http://127.0.0.1:5194/scene-3d.html?demo=mcu-debug) 运行含 STM32F103 + MPU6050 + 平衡车底盘的联仿场景，同时在控制台挂载 `scene3dDemo.debug`（`workbench.debug`）；目标芯片命中断点/停核时仅该器件进入 `halted`，虚拟时间、物理刚体与其余器件持续推进。
3. **物理 + 多分区联仿**：[`?demo=robotics-arena`](http://127.0.0.1:5194/scene-3d.html?demo=robotics-arena) 与 [`?demo=balance-robot`](http://127.0.0.1:5194/scene-3d.html?demo=balance-robot) 按需懒加载 `@mica-js/physics-mujoco` 并按固定接线划分独立电气分区运行。

演示使用 SDK 构建参数化坡道、STM32 GLB 板卡、底盘、探头、机械臂和测距探头。

点击「器件」查看发布包的 `icon` 封面，例如带丝印的 STM32 板卡和平衡车底盘。点击器件后按同一个发布锁进入放置。

运行仿真后选择「推拽」：轻点刚体可轻推，直接拖动可稳定抓取。触屏长按 400 毫秒，蓝环变橙后拖动即可按抓取点施力，等同于桌面端按住 Shift 拖拽。长按后直接松手不会轻推；第二指按下会结束抓取，双指可缩放视角。

选择「扶正」后，点击或轻触倒下的车身或车轮。绿色边框与向上箭头表示正在扶正。车身抬起后会等待倾角和转速稳定再下降；遇阻时等待最多 400 毫秒。辅助力撤销后由原控制器继续控制，无需重启仿真。重新拖拽可中断扶正。

左键选择器件，右键旋转视角，中键平移，滚轮缩放。可用三轴手柄或检查器修改位姿。
编辑时可按 `Delete` 删除选中的器件，并用撤销恢复。检查器顶部可修改器件名称，或按 `F2` 聚焦名称输入框。
器件库和预置模板由示例宿主以工作台视图提供：点击「器件」打开，搜索并选择器件或「底盘巡检车」模板。
器件放置与模板插入都走 `scene3d.placeDevice` / `scene3d.placeTemplate` 命令。
在器件库选择底盘，点击视口地面放置。再选探头，将放置目标设为「底盘 · deck」，移动光标至底盘上方
即可预览吸附。按住 `Alt` 预览自由放置，左键确认，`Esc` 取消。一次确认可用一次撤销恢复。
在检查器中更改挂载目标，在对象列表的树中查看挂载层级。顶部栏由示例宿主提供，保存写入浏览器
`localStorage`，刷新后读取。
点击「运行」查看由示例模型驱动的板载 LED，「重启」重新创建模型，「停止」返回编辑。
打开 [`?demo=wrist`](http://127.0.0.1:5194/scene-3d.html?demo=wrist)，运行后在右侧「调试」中改变 `wrist`
预览角度。测距探头、接线锚点和青色采样箭头随腕部转动。角度只在当前运行预览中有效。

运行多车场景时，Playground 按固定接线划分独立电路，每个分区由一个电气 Worker 运行，所有车仍在同一个 MuJoCo 世界里碰撞。分线程运行覆盖执行器、IMU、编码器、单条测距射线和接触传感器。

选中器件后，可在检查器中展开「基本信息」修改名称和挂载目标，在「空间变换」编辑位置和旋转。器件声明的可配置参数位于「器件属性」。

在「场景设置」的「物理仿真」分组中，可切换仿真精度和重力预设。「地面属性」分组用于调整摩擦系数和弹性系数，支持图片上传时也可直接拖入地面图片。

「仿真精度」随场景保存，下次运行时生效。新场景和未保存该设置的已有场景默认使用「快速」，联仿步长为 2 ms，包含四个 0.5 ms 物理子步。支持分线程的场景同时推进电气和物理，物理算完即发送传感器快照。各板完成本步计算后应用反馈，所有板完成后开始下一步。电机指令在下一步生效。使用相机等需要直接访问物理世界的场景以 2 ms 顺序推进。负载过高时，整场仿真按最慢的计算进度降低实际倍率。

对反馈延迟敏感的场景可选择「精确」，使用场景配置的步长，在每步先计算电路再推进物理。

### 下游 Playground 的 3D 包版本

x-botlab/xbotlab#1316 的本地验证使用 `@mica-js/editor@0.19.3` 和 `@mica-js/physics-mujoco@0.0.4`。
两个 tarball 都精确依赖 `@mica-js/document@0.9.0`。此前的 `document@0.8.0` 早于物理配置解析和路径采样 API，
而 `editor@0.19.2` 和 `physics-mujoco@0.0.3` 已经使用这些 API。

发版前联调可在临时副本中运行 `pnpm run version-packages` 和 `pnpm run pack-packages`，从
`.release-pack/packages/` 一起安装 document、editor、physics-mujoco、sdk（0.20.3）、simulator（2.19.3）
和 widget（0.6.5）的 `.tgz`。消费项目还需安装编辑器使用的 React 19 和 React DOM 19。

已在工作区外的空 npm 项目中验证：Node 24 的 ESM 可直接导入 `@mica-js/editor/scene-3d`，并从文档子路径导入
`resolveScene3DPhysics` 和 `sampleScene3DPathPoints`。Vite 8.3.4 使用发布入口构建编辑器和
[物理 Worker](src/scene-3d-worker.ts)，生成主线程 JS、独立 Worker JS 和 MuJoCo WASM，无 `MISSING_EXPORT`。
此验证覆盖生产打包，浏览器内的联合仿真运行另行验收。

## 引脚融合交互原型

`/fusion-demo.html` 以 AT89C52、LED 和 16 个独立轻触开关组成 4×4 矩阵，演示单一场景中的逐引脚接线：

- 场景按封装真实尺寸绘制，1 单位 = 0.2 mm：AT89C52 为 DIP-40（50.8 × 15.2 mm，脚距 2.54 mm，脚号与真实封装一致），16 个 SMD 轻触开关各为 6 × 6 × 5 mm（1.6 × 1.2 mm 四角焊盘、3.5 mm 圆形按帽、12.4 mm 中心距），LED 与 330 Ω 电阻为 SMD 1206（3.2 × 1.6 mm）。
- 每个开关是独立器件（S1–S16，4 个引脚）：1 / 2 为同一触点、3 / 4 为另一触点，器件内部由细线标出短接关系；点击 2 或 4 号脚按 1 / 3 号脚处理，不会误判成第二个网络。
- 每个器件分为四层：抓取层（拖动与选中）、底图（封装外形、丝印、焊盘）、状态覆盖层（发光点、按键闭合、扫描高亮）、引脚层（命中区与脚名）。隐藏底图时其余三层保留。
- 画风为扁平技术图：细线描边、平涂填充，不使用渐变、投影或写实材质；LED 画成两点焊盘加中间发光点，点亮时发光点变红并带光晕；开关画成深色方体、圆形按帽与四角焊盘。
- 只有编辑与运行两种模式：编辑模式同时完成布局与接线，运行模式只观测状态。
- 运行视图的三个显示选项——底图、接线与引脚、位号——在编辑态即可设置，切换到运行后生效；编辑态始终显示底图、导线、引脚与位号。
- 运行模式默认隐藏导线与引脚，只留器件状态层；勾选“运行时显示接线”恢复完整导线和引脚。
- 运行模式可按器件关闭底图（检查器勾选框或全局开关）。底图关闭后只保留状态覆盖层与位号，单片机这类纯逻辑器件可完全退出画面。
- 位号（U1 / S1–S16 / D1 / R1）可单独隐藏，取消“运行时显示位号”后 LED 只留 ON/OFF、电阻只留 330Ω、开关只留按帽上的按键字符。
- 滚轮以鼠标位置为中心缩放，按钮相对适应视图缩放 0.25–32 倍；中键或空格 + 左键拖动平移，适应画布恢复视图。
- 双击芯片或点击检查器的“放大引脚”进入 180% 视图；实际缩放达到 150% 后显示 MCU 脚名和脚号，低倍率点击 MCU 引脚先聚焦再接线。
- 导线 0.9 屏幕像素，命中宽度 8 屏幕像素；引脚命中区域最小 11 屏幕像素，并限制为不超过脚距的 85%，避免邻脚抢占点击。缩放和平移不修改网络。
- 矩阵网络按总线绘制：每一行有一条行总线，行内 4 个开关的 1 号脚引出短支线接入；每一列有一条列总线，列内开关的 3 号脚引出短支线接入，再由一条引线接到 MCU 的 P1.0–P1.7。
- 运行时 P1.0–P1.3 扫描行、P1.4–P1.7 读取列，P2.0 低电平驱动 LED；按住任一开关点亮，松开熄灭，支持指针和空格 / Enter。断开任一行或列，该行或列的开关无法识别。
- 接线在编辑模式完成：点击两个引脚建立或合并网络；点击网络查看成员和断开。供电通过理想网标表示，禁止直接合并 +5V 与 GND。
- 导出完整引脚、网络成员、以 mm 标注的尺寸和每个开关各自的 `press` 绑定 `89c52-keys-led.demo.json`；重置恢复初始场景。

这是交互设计原型，运行采用本地矩阵扫描逻辑，未执行 8051 固件、未接入仿真内核；时钟和复位由
演示逻辑提供。导出为独立演示格式，不作为现有 `.sch` / `.cnv` 加载；拖动包含器件碰撞检查，
导线使用简化折线，尚无障碍物绕线。按键识别演示独立单键通路，不模拟多键鬼键与模拟电压。

仅预览此原型时，无需构建组件，在仓库根目录运行：

```bash
pnpm --filter @mica-js/playground exec vite --host 127.0.0.1 --port 5198 --strictPort
```

打开 `http://127.0.0.1:5198/fusion-demo.html`。

## 暂时保留的集成资产

- `public/schematics`、`public/canvases`：旧示例文档。
- `public/devices`、`public/widgets`：旧器件与 widget 示例包。
- `public/assets`：位图与固件示例。

新主页面不依赖这些资产。

## 运行

在仓库根目录运行：

```bash
pnpm --filter @mica-js/playground dev
```

开发服务器地址以终端输出为准。打开首页即可使用主示例；`/device-demo.html` 打开独立器件演示。
