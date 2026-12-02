import type { FusedDocument } from '@mica-js/document/fused';
import type { IWorkbenchDiagnostic } from '../types';
import { Icon } from '../parts/activity-bar-part';

const levels = [
  { severity: 'error', label: '错误', icon: 'error' },
  { severity: 'warning', label: '警告', icon: 'warning' },
  { severity: 'info', label: '提示', icon: 'info' },
] as const;

const descriptions: Readonly<Record<string, readonly [string, string] | undefined>> = {
  'layout/body-overlap': ['器件外形重叠', '可以在画布上移动器件，将它们分开。'],
  'view2d/unsupported': ['无法显示在 2D 视图中', '此器件未定义 2D 外形。'],
  'view2d/render-failed': ['2D 绘制失败', '器件的动态图形可能无法显示。'],
  'runtime/presentation-failed': ['器件显示异常', '视图可能无法显示或更新。'],
  'runtime/prepare-failed': ['仿真准备失败', '请查看技术详情，确认是哪个器件或资源未能加载。'],
  'device/unavailable': ['器件加载失败', '请检查文档锁定的器件版本是否可用。'],
  'view/load-failed': ['器件面板加载失败', '此面板暂时无法使用。'],
  'view/bridge-failed': ['器件面板连接中断', '面板无法与工作台交换数据。'],
  'view/execution-failed': ['器件面板运行异常', '面板中的数据或控件可能无法更新。'],
  'audio/failed': ['音频异常', '仿真声音可能无法播放或更新。'],
  'save/failed': ['文档保存失败', '本次修改尚未保存。'],
};

export function ProblemsView(props: {
  readonly diagnostics: readonly IWorkbenchDiagnostic[];
  readonly instances: readonly Pick<FusedDocument['instances'][number], 'id' | 'designator'>[];
  readonly onReveal: (id: string) => void;
}) {
  const instances = new Map(props.instances.map((instance) => [instance.id, instance]));
  return (
    <section className="mica-wb-problems" aria-label="问题">
      {props.diagnostics.length === 0 ? (
        <p className="mica-wb-empty">暂无问题</p>
      ) : (
        <ul className="mica-wb-problem-list" role="list">
          {levels.flatMap(({ severity, label, icon }) =>
            props.diagnostics
              .filter((diagnostic) => diagnostic.severity === severity)
              .map((diagnostic) => {
                const instance = instances.get(diagnostic.instanceId ?? '');
                const description = Object.hasOwn(descriptions, diagnostic.code)
                  ? descriptions[diagnostic.code]
                  : undefined;
                const title = description?.[0] ?? (diagnostic.message || '问题详情不可用');
                return (
                  <li
                    key={JSON.stringify([
                      severity,
                      diagnostic.code,
                      diagnostic.instanceId,
                      diagnostic.message,
                    ])}
                    className={`mica-wb-diagnostic is-${severity}`}
                  >
                    <span className="mica-wb-diagnostic-level">
                      <Icon name={icon} /> {label}
                    </span>
                    <strong>
                      {instance?.designator ? `${instance.designator} · ${title}` : title}
                    </strong>
                    {description !== undefined && <p>{description[1]}</p>}
                    {instance !== undefined && (
                      <button type="button" onClick={() => props.onReveal(instance.id)}>
                        {instance.designator ? `定位 ${instance.designator}` : '定位器件'}
                      </button>
                    )}
                    <details>
                      <summary>技术详情</summary>
                      <code>{diagnostic.code}</code>
                      {description !== undefined && <p>{diagnostic.message}</p>}
                    </details>
                  </li>
                );
              }),
          )}
        </ul>
      )}
    </section>
  );
}
