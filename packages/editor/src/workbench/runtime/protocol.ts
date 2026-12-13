/**
 * Shared presentation property and model client contracts used by the fused and scene-3d workbenches.
 */
import type { Event } from '@mica-js/core/lifecycle';
import type { Value } from '@mica-js/document/fused';
import type { MemoryProgram, ModelEvent, ProgramFile, ProgramFiles } from '@mica-js/sdk/fused';

/** One loaded firmware segment of a presentation snapshot (RFC 0026). */
export interface IFusedFirmwareSegment {
  readonly addressSpace: string;
  readonly address: number;
  /** Segment bytes; an independent copy owned by the presentation snapshot. */
  readonly bytes: Uint8Array;
}

/** Read-only firmware snapshot a presentation may read (RFC 0026). */
export interface IFusedFirmwareSnapshot {
  readonly kind: 'firmware';
  readonly segments: readonly IFusedFirmwareSegment[];
}

export interface IFusedProgramFilesSnapshot {
  readonly kind: 'filesystem';
  readonly files: readonly ProgramFile[];
}

/**
 * One resolved property value a presentation may read.
 *
 * Scalars stay plain; `image` and `binary` properties are their resolved bytes; `firmware`
 * properties are the loaded, segment-addressable snapshot. Resolution happens in the simulation
 * worker, so an unresolved property rejects the presentation instead of shrinking its props.
 */
export type FusedPresentationValue =
  | string
  | number
  | boolean
  | null
  | Uint8Array
  | IFusedFirmwareSnapshot
  | IFusedProgramFilesSnapshot;

export type FusedResolvedPresentationProps = Readonly<
  Record<string, string | number | boolean | null | Uint8Array | MemoryProgram | ProgramFiles>
>;

/** Read-only plain property snapshot handed to a presentation. */
export type FusedPresentationProps = Readonly<Record<string, FusedPresentationValue>>;

/** One model event as it crosses the sandbox boundary. */
export interface IFusedModelEventWire {
  readonly instanceId: string;
  readonly event: string;
  readonly payload: ModelEvent<Value>;
  readonly stateGeneration?: number;
}

/** Dynamic methods of one display-side model client; only declared names resolve. */
export type FusedModelMethods = Readonly<Record<string, (params: Value) => Promise<Value>>>;

/** Declared event outlets of one model client. */
export type FusedModelEvents = Readonly<Record<string, Event<ModelEvent<Value>>>>;

/**
 * Model client handed to a presentation or to the editor.
 *
 * Structurally the RFC 0021 `ModelClient` of a dynamically declared interface: methods are
 * asynchronous and every event is a core `Event` of a `ModelEvent` payload.
 */
export interface IFusedModelClient {
  readonly methods: FusedModelMethods;
  readonly events: FusedModelEvents;
}
