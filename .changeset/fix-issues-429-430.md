---
'@mica-js/simulator': patch
---

修复电气求解快路径后 `runSolve` 命中陈旧块缓存导致节点电压冻结（#429），以及 `boardFusion` 下 `promoteDeadPin` 未沿耦合图传递激活关联 `dead` 网络（#430）。
