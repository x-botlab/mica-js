/**
 * 从器件包清单推导二进制运行状态的种子槽（RFC 0020 / RFC 0021）。
 *
 * 种子槽只在能被唯一确定时才生成：
 *
 * - 属性必须声明为 `binary` 且带 `maxBytes`，宿主才知道映像长度；
 * - 模型必须恰有一个「无参、返回 binary」的方法与一个 binary 事件，宿主才知道读取与订阅入口；
 * - 多属性或多候选无法唯一配对，宁可不提供种子，也不把映像写到错误的属性上。
 *
 * `disk` 属性的持久化由宿主的 `device-data/` 读写入口负责，不属于种子槽。
 */
export function stateSeeds(manifest) {
  const binaries = Object.entries(manifest.properties ?? {})
    .filter(
      ([, descriptor]) => descriptor.type === 'binary' && typeof descriptor.maxBytes === 'number',
    )
    .map(([property, descriptor]) => ({ property, byteLength: descriptor.maxBytes }));

  if (binaries.length === 0) return [];

  const methods = Object.entries(manifest.model?.methods ?? {})
    .filter(([, method]) => method.params?.type === 'null' && method.returns?.type === 'binary')
    .map(([name]) => name);
  const events = Object.entries(manifest.model?.events ?? {})
    .filter(([, event]) => event?.type === 'binary')
    .map(([name]) => name);

  if (binaries.length !== 1 || methods.length !== 1 || events.length !== 1) {
    console.warn(
      `[workbench] ${manifest.publisher}:${manifest.name} 声明了 ${binaries.length} 个 binary 属性、` +
        `${methods.length} 个 binary 方法、${events.length} 个 binary 事件；无法唯一配对，跳过状态种子。`,
    );
    return [];
  }

  return [{ ...binaries[0], method: methods[0], event: events[0] }];
}
