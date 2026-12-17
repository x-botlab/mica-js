export {
  buildAliasGroups,
  createIdentityAlias,
  hasValArgA,
  hasValArgB,
  hasValArgC,
  isBoolProducingOp,
  isPureOp,
  isValueOp,
  materializeBlock,
  resolveAlias,
  rewriteOpValRefs,
  runPassPipeline,
  type CpuOptContext,
  type CpuOptimizationPass,
  type PipelineOptions,
} from './context.js';
export { regForwardPass } from './reg-forward.js';
export { constPeepholePass } from './const-peephole.js';
export { localCsePass } from './local-cse.js';
export { directMemForwardPass } from './direct-mem-forward.js';
export { dcePass } from './dce.js';
export { compactPass } from './compact.js';
export { loopFoldPass, recognizeLoopFold } from './loop-fold.js';
export { verifyCpuBlock } from './verify.js';
