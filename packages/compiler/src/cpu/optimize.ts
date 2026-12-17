import type { CpuArenaLayout, CpuBlock } from './types.js';
import {
  compactPass,
  constPeepholePass,
  dcePass,
  directMemForwardPass,
  localCsePass,
  loopFoldPass,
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
      (ctx.passStats['local-cse'] ?? 0) === 0 &&
      (ctx.passStats['direct-mem-forward'] ?? 0) === 0
    ) {
      return false;
    }
    return constPeepholePass.run(ctx);
  },
};

export const DEFAULT_CPU_PASSES: readonly CpuOptimizationPass[] = [
  regForwardPass,
  constPeepholePass,
  localCsePass,
  directMemForwardPass,
  conditionalSecondConstPeepholePass,
  dcePass,
  compactPass,
  loopFoldPass,
];

/**
 * Optimizes a decoded CpuBlock through the multi-pass CpuIR optimization pipeline:
 * 1. Register & flag value forwarding
 * 2. Constant folding, algebraic simplification, mask pruning, strength reduction & static branch folding
 * 3. Local Common Subexpression Elimination (GVN)
 * 4. Single-core direct-memory forwarding & dead-store elimination
 * 5. Conditional follow-up constant folding
 * 6. Backward Dead-Flag & Dead-Register Elimination (DFE)
 * 7. NOP compaction & dense SSA ValueID renumbering
 * 8. Closed-form loop folding (spin / affine / memfill / mem_affine)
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
