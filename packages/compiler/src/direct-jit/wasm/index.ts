import type { DirectJitBinding } from '../../types.js';
import {
  type ArtifactBindingContext,
  type ArtifactCacheState,
  type ResidentResume,
  type ResidentShard,
  type ResidentStep,
  artifactShardFactory,
  shardSourceKey,
} from '../artifacts.js';
import type { Instruction } from '../instruction.js';
import { type CompiledWasmShardArtifact, compileWasmShardArtifact } from './compiler.js';
import {
  type WasmRegisteredShard,
  type WasmSessionRuntime,
  createWasmSessionRuntime,
} from './runtime.js';

export type { WasmShardPlan } from './layout.js';
export { createWasmSessionRuntime, type WasmRegisteredShard, type WasmSessionRuntime };

export const WASM_SHARD_MAX_ENTRIES = 128;
const MAX_ARTIFACT_WASM_SHARDS = 256;
const MAX_ARTIFACT_WASM_BYTES = 8 * 1024 * 1024;

export interface WasmResidentShardResult {
  readonly functions: { readonly step: ResidentStep; readonly resume: ResidentResume | undefined };
  readonly registration: WasmRegisteredShard;
  readonly bytes: number;
  readonly reused: boolean;
}

/**
 * Compile eligible looping shard entries into a cached Wasm module and register
 * an instance inside the shared session runtime with lazy/prebuilt JS shard fallback.
 */
export function compileWasmResidentShard(
  shard: ResidentShard,
  orderedEntries: readonly Instruction[],
  binding: DirectJitBinding,
  artifact: ArtifactCacheState,
  context: ArtifactBindingContext,
  buildFallbackSource: () => string,
  wasmSession: WasmSessionRuntime,
  edgeTrack: boolean,
): WasmResidentShardResult | undefined {
  if (orderedEntries.length > WASM_SHARD_MAX_ENTRIES) return undefined;
  const wasmKey = shardSourceKey(context, 'shard', 0, orderedEntries, 'wasm');
  let entry = artifact.wasmShards.get(wasmKey);
  let reused = false;
  if (entry !== undefined) {
    artifact.wasmShards.delete(wasmKey);
    artifact.wasmShards.set(wasmKey, entry);
    reused = true;
  } else {
    const compiled = compileWasmShardArtifact(orderedEntries, binding);
    if (compiled === undefined) return undefined;
    const bytes = compiled.plan.wasmBytes;
    if (bytes <= MAX_ARTIFACT_WASM_BYTES) {
      while (
        artifact.wasmShards.size >= MAX_ARTIFACT_WASM_SHARDS ||
        artifact.wasmShardBytes + bytes > MAX_ARTIFACT_WASM_BYTES
      ) {
        const oldest = artifact.wasmShards.keys().next().value;
        if (oldest === undefined) break;
        const evicted = artifact.wasmShards.get(oldest)!;
        artifact.wasmShards.delete(oldest);
        artifact.wasmShardBytes -= evicted.bytes;
        artifact.stats.evictions++;
      }
      entry = { value: compiled, bytes };
      artifact.wasmShards.set(wasmKey, entry);
      artifact.wasmShardBytes += bytes;
    } else {
      entry = { value: compiled, bytes };
    }
  }

  const compiled = entry.value as CompiledWasmShardArtifact;
  const { module, plan } = compiled;

  const jsKey = shardSourceKey(
    context,
    'shard',
    shard.id,
    shard.entries,
    binding.host === true ? 'h' : '-',
  );
  let fallbackFunctions: readonly [ResidentStep, ResidentResume | undefined] | undefined;
  const ensureFallback = (): readonly [ResidentStep, ResidentResume | undefined] => {
    if (fallbackFunctions === undefined) {
      fallbackFunctions = artifactShardFactory(artifact, jsKey, buildFallbackSource).functions;
    }
    return fallbackFunctions;
  };

  try {
    const handlers = wasmSession.registerShard(
      module,
      plan,
      shard.resumable,
      () => ensureFallback()[0],
      () => ensureFallback()[1],
      edgeTrack,
    );
    if (handlers === undefined) return undefined;
    return {
      functions: { step: handlers.step, resume: handlers.resume },
      registration: handlers.registration,
      bytes: entry.bytes,
      reused,
    };
  } catch {
    return undefined;
  }
}
