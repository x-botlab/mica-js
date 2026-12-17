import type { CpuArenaLayout, CpuBlock } from './types.js';
import {
  compactPass,
  constPeepholePass,
  dcePass,
  directMemForwardPass,
  ifConvertPass,
  knownBitsPass,
  localCsePass,
  loopFoldPass,
  memGvnPass,
  regForwardPass,
  runPassPipeline,
  verifyCpuBlock,
  type CpuOptContext,
  type CpuOptimizationPass,
  type PipelineOptions,
} from './passes/index.js';

export * from './passes/index.js';

const conditionalSecondConstPeepholePass: CpuOptimizationPass = {
  name: 'const-peephole-2',
  run(ctx: CpuOptContext): boolean {
    if (
      (ctx.passStats['known-bits'] ?? 0) === 0 &&
      (ctx.passStats['local-cse'] ?? 0) === 0 &&
      (ctx.passStats['direct-mem-forward'] ?? 0) === 0 &&
      (ctx.passStats['mem-gvn'] ?? 0) === 0
    ) {
      return false;
    }
    return constPeepholePass.run(ctx);
  },
};

export const DEFAULT_CPU_PASSES: readonly CpuOptimizationPass[] = [
  regForwardPass,
  ifConvertPass,
  constPeepholePass,
  knownBitsPass,
  localCsePass,
  directMemForwardPass,
  memGvnPass,
  conditionalSecondConstPeepholePass,
  dcePass,
  compactPass,
  loopFoldPass,
];

/**
 * Optimizes a decoded CpuBlock through the multi-pass CpuIR optimization pipeline:
 * 1. Register & flag value forwarding
 * 2. Pure diamond IF/ELSE conversion to branchless SELECT & branch canonicalization
 * 3. Constant folding, algebraic simplification, mask pruning, strength reduction & static branch folding
 * 4. Forward KnownBits & range propagation, bit-proven narrowing, comparison & carry/overflow folding
 * 5. Local Common Subexpression Elimination (GVN)
 * 6. Single-core direct-memory forwarding & dead-store elimination
 * 7. Symbolic base+offset memory GVN, cross-width load forwarding & dead-store elimination
 * 8. Conditional follow-up constant folding
 * 9. Backward Dead-Flag & Dead-Register Elimination (DFE)
 * 10. NOP compaction & dense SSA ValueID renumbering
 * 11. Closed-form loop folding (spin / affine / memfill / memcopy / mem_affine)
 */
export function optimizeCpuBlock(
  layout: CpuArenaLayout,
  block: CpuBlock,
  options?: PipelineOptions,
): CpuBlock {
  return runPassPipeline(layout, block, DEFAULT_CPU_PASSES, {
    ...options,
    verifyBlock: options?.verifyBlock ?? verifyCpuBlock,
  });
}
