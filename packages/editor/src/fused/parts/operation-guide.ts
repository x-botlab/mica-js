import type { GuideChapter } from '../../workbench/operation-guide.js';
import type { IWorkbenchState, IWorkbenchTarget } from '../types';

export const fusedChapters = [
  {
    id: 'canvas',
    diagram: 'pan',
    title: '画布导航',
    icon: 'move',
    rows: [
      { label: '平移画布', action: '按住鼠标中键拖动', touch: '用选择工具拖动画布空白处' },
      { label: '缩放', action: '在目标处滚动滚轮', touch: '轻点画布下方的 − 或 ＋' },
      { label: '查看全图', action: '点击「适应」' },
      { label: '定位器件', action: '打开「器件列表」，选择器件' },
      { label: '更多工具', action: '工具栏放不下时，点击「…」' },
      { label: '操作指南', action: '按 `?` 打开，按 `Esc` 关闭', touch: '轻点右下角的问号' },
    ],
  },
  {
    id: 'selection',
    diagram: 'move',
    title: '选择与编辑',
    icon: 'cursor',
    rows: [
      { label: '选择对象', action: '用「选择」点击对象，点击空白处清空选择' },
      { label: '追加选择', action: '按住 `Shift` 点击其他器件或标注', touch: null },
      { label: '查看属性', action: '双击器件或标注', touch: '选中对象，打开右侧的「信息」' },
      { label: '移动', action: '拖动器件、位号、端子或网标' },
      {
        label: '旋转 90°',
        action: '选中器件或端子后按 `空格`',
        touch: '选中器件或端子，轻点「旋转」',
      },
      {
        label: '删除选中项',
        action: '画布聚焦时按 `Delete` 或 `Backspace`',
        touch: '轻点「删除」',
      },
      { label: '临时关闭网格吸附', action: '拖动或放置时按住 `Alt`', touch: null },
    ],
  },
  {
    id: 'placement',
    diagram: 'place',
    title: '放置器件',
    icon: 'circuit-board',
    rows: [
      { label: '放置', action: '选好待放置的器件，点击画布上的目标位置' },
      { label: '调整朝向', action: '放置前按 `空格` 旋转 90°', touch: '放置前轻点「旋转」' },
      { label: '取消放置', action: '按 `Esc` 或右击画布', touch: '轻点「取消」' },
    ],
  },
  {
    id: 'wire',
    title: '接线',
    icon: 'plug',
    diagram: 'wire',
    rows: [
      { label: '快速起线', action: '用「选择」点击尚未接线的引脚' },
      { label: '指定起点', action: '用「接线」点击引脚、端子、节点、导线或空白处' },
      { label: '添加折点', action: '依次点击空白处，导线自动直角转弯' },
      { label: '完成连接', action: '点击目标引脚、端子、节点或已有导线' },
      { label: '在空白处结束', action: '双击空白处', touch: '轻点空白处，再点「完成」' },
      { label: '取消接线', action: '按 `Esc` 或右击画布', touch: '轻点「取消」' },
      { label: '调整走线', action: '切回「选择」，拖动导线的线段' },
    ],
  },
  {
    id: 'annotation',
    diagram: 'label',
    title: '电源、接地与网标',
    icon: 'tag',
    rows: [
      { label: '放置端子', action: '选择「电源」或「接地」，点击连接位置' },
      { label: '旋转端子', action: '放置前按 `空格`', touch: '放置前轻点「旋转」' },
      { label: '添加网标', action: '选择「网标」，填写名称，再点击连接位置' },
      { label: '修改名称或电压', action: '选中标注，在「信息」中修改属性' },
      { label: '取消放置', action: '按 `Esc` 或右击画布', touch: '轻点「取消」' },
    ],
  },
  {
    id: 'simulation',
    diagram: 'run',
    title: '运行仿真',
    icon: 'play',
    rows: [
      { label: '开始仿真', action: '点击工具栏的「运行」' },
      { label: '操作器件', action: '在支持交互的器件上按下、拖动或松开' },
      { label: '查看速度', action: '左下角显示仿真相对现实时间的速度' },
      { label: '重新开始', action: '点击「重启」' },
      { label: '返回编辑', action: '点击「停止」' },
    ],
  },
  {
    id: 'document',
    title: '文档与历史',
    icon: 'history',
    rows: [
      { label: '保存', action: '`Ctrl` + `S`', touch: null },
      { label: '撤销', action: '`Ctrl` + `Z`', touch: null },
      { label: '重做', action: '`Ctrl` + `Shift` + `Z` 或 `Ctrl` + `Y`', touch: null },
      { label: 'Mac 快捷键', action: '将 `Ctrl` 换成 `⌘`', touch: null },
      { label: '查看诊断', action: '打开右侧的「问题」，查看详情或定位器件' },
    ],
  },
] as const satisfies readonly GuideChapter[];

export function fusedGuideContext(
  state: IWorkbenchState,
  placing: boolean,
  wiring: boolean,
  selection: readonly IWorkbenchTarget[],
): (typeof fusedChapters)[number]['id'] {
  if (state.mode === 'run') return 'simulation';
  if (placing) return 'placement';
  if (wiring || state.tool === 'wire') return 'wire';
  if (state.tool !== 'select') return 'annotation';
  const target = selection.length === 1 ? selection[0] : undefined;
  if (target?.kind === 'wire' || target?.kind === 'node') return 'wire';
  if (target?.kind === 'label' || target?.kind === 'reference') return 'annotation';
  return selection.length > 0 ? 'selection' : 'canvas';
}

export function fusedGuideLayout(width: number, height: number) {
  if (width <= 720 && width <= height) return 'bottom';
  if (width <= 720 || (width <= 960 && height <= 540)) return 'side';
  return 'desktop';
}
