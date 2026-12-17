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
export { ifConvertPass } from './if-convert.js';
export { constPeepholePass } from './const-peephole.js';
export { knownBitsPass } from './known-bits.js';
export { localCsePass } from './local-cse.js';
export { directMemForwardPass } from './direct-mem-forward.js';
export { memGvnPass } from './mem-gvn.js';
export { dcePass } from './dce.js';
export { compactPass } from './compact.js';
export { loopFoldPass, recognizeLoopFold } from './loop-fold.js';
export { recognizeSimdLoop } from './loop-simd.js';
export { verifyCpuBlock } from './verify.js';
