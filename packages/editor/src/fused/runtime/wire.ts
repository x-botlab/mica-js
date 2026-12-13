/**
 * Failure and transfer conventions of the fused sandbox bridge (RFC 0025).
 *
 * RPC carries only `name` and `message` across a sandbox boundary, so a contract failure travels as
 * JSON inside the message and is rebuilt on the other side. Nothing here imports device or model
 * code: the main thread must never pull model execution into its own bundle.
 */
import type {
  IFusedFirmwareSnapshot,
  IFusedProgramFilesSnapshot,
  IFusedInstancePresentation,
  IFusedOverlayFrame,
  IFusedPrepareResult,
  IFusedPrepareRequest,
} from './protocol';
import { transferBytes } from '../../workbench/runtime/wire';

export {
  FUSED_WIRE_FAILURE,
  FusedBridgeError,
  fromWireFailure,
  isFusedBridgeError,
  mapWireFailure,
  messageOf,
  toWireFailure,
  transferBytes,
} from '../../workbench/runtime/wire';
export type { IFusedBridgeErrorOptions, IFusedFailurePayload } from '../../workbench/runtime/wire';

/** Whether a value is a decodable overlay bitmap of this realm. */
export function isImageBitmap(value: unknown): value is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap;
}

/** Transfer list of one `prepare` result: every byte snapshot of the presentation props. */
export function transferPresentationBytes(member: string, value: unknown): readonly Transferable[] {
  if (member === 'call') return transferBytes(value);
  const buffers = new Set<ArrayBuffer>();
  const placementInstance =
    member === 'describePlacement' ? (value as IFusedInstancePresentation | undefined) : undefined;
  const prepared = member === 'prepare' ? (value as IFusedPrepareResult | undefined) : undefined;
  if (member !== 'prepare' && member !== 'describePlacement') return [];
  for (const instance of [
    ...(prepared?.instances ?? []),
    ...(placementInstance === undefined ? [] : [placementInstance]),
  ]) {
    for (const prop of Object.values(instance.props)) collectPropBytes(prop, buffers);
  }
  for (const state of prepared?.deviceState ?? []) collectPropBytes(state.image, buffers);
  return [...buffers];
}

/** The host provides a fresh independent image to each prepare or load request. */
export function transferDeviceState(
  member: string,
  args: readonly unknown[],
): readonly Transferable[] {
  if (member !== 'prepare' && member !== 'load') return [];
  const request = args[0] as IFusedPrepareRequest | undefined;
  return (request?.deviceState ?? []).flatMap(({ image }) => transferBytes(image));
}

function collectPropBytes(value: unknown, buffers: Set<ArrayBuffer>): void {
  if (value instanceof Uint8Array) {
    if (value.buffer instanceof ArrayBuffer) buffers.add(value.buffer);
    return;
  }
  const snapshot = value as IFusedFirmwareSnapshot | IFusedProgramFilesSnapshot | null;
  if (snapshot === null || typeof snapshot !== 'object') return;
  if (snapshot.kind === 'filesystem') {
    for (const file of snapshot.files) collectPropBytes(file.data, buffers);
    return;
  }
  if (snapshot.kind !== 'firmware') return;
  for (const segment of snapshot.segments) {
    if (segment.bytes instanceof Uint8Array && segment.bytes.buffer instanceof ArrayBuffer) {
      buffers.add(segment.bytes.buffer);
    }
  }
}
/** Transfer list of one placement or regular overlay render result. */
export function transferOverlayFrame(member: string, value: unknown): readonly Transferable[] {
  if (member !== 'render' && member !== 'renderPreview') return [];
  const frame = value as IFusedOverlayFrame | undefined;
  if (frame === undefined || frame === null) return [];
  return isImageBitmap(frame.bitmap) ? [frame.bitmap] : [];
}

/** Transfer list of one host package `read` result. */
export function transferPackageBytes(member: string, value: unknown): readonly Transferable[] {
  return member === 'read' ? transferBytes(value) : [];
}

/** Transfer list of one host `readResource` or `readDisk` result. */
export function transferResourceBytes(member: string, value: unknown): readonly Transferable[] {
  return member === 'readResource' || member === 'readDisk' ? transferBytes(value) : [];
}

export function transferProgramArtifact(member: string, value: unknown): readonly Transferable[] {
  if (member !== 'resolveProgramProject') return [];
  const artifact = value as {
    readonly kind?: string;
    readonly data?: Uint8Array;
    readonly files?: readonly { readonly data: Uint8Array }[];
  };
  const files = artifact.files;
  return [
    ...new Set(
      files ? files.flatMap((file) => transferBytes(file.data)) : transferBytes(artifact.data),
    ),
  ];
}

/** Transfer list for `readMemory` (`Uint8Array`) and `disassemble` instruction `bytes` payloads. */
export function transferDebugResult(member: string, value: unknown): readonly Transferable[] {
  if (member === 'readMemory') return transferBytes(value);
  if (member === 'disassemble' && Array.isArray(value)) {
    const buffers = new Set<Transferable>();
    for (const entry of value) {
      const bytes = (entry as { readonly bytes?: unknown } | null | undefined)?.bytes;
      for (const buffer of transferBytes(bytes)) buffers.add(buffer);
    }
    return [...buffers];
  }
  return [];
}
