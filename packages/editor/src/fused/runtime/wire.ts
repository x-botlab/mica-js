/**
 * Failure and 2D overlay transfer conventions of the fused sandbox bridge (RFC 0025).
 *
 * Re-exports shared failure and simulation transfer helpers from `workbench/runtime/wire`.
 */
import type { IFusedOverlayFrame } from './protocol';

export {
  FUSED_WIRE_FAILURE,
  FusedBridgeError,
  fromWireFailure,
  isFusedBridgeError,
  mapWireFailure,
  messageOf,
  toWireFailure,
  transferBytes,
  transferDebugResult,
  transferDeviceState,
  transferPackageBytes,
  transferPresentationBytes,
  transferProgramArtifact,
  transferResourceBytes,
} from '../../workbench/runtime/wire';
export type { IFusedBridgeErrorOptions, IFusedFailurePayload } from '../../workbench/runtime/wire';

/** Whether a value is a decodable overlay bitmap of this realm. */
export function isImageBitmap(value: unknown): value is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap;
}

/** Transfer list of one placement or regular overlay render result. */
export function transferOverlayFrame(member: string, value: unknown): readonly Transferable[] {
  if (member !== 'render' && member !== 'renderPreview') return [];
  const frame = value as IFusedOverlayFrame | undefined;
  if (frame === undefined || frame === null) return [];
  return isImageBitmap(frame.bitmap) ? [frame.bitmap] : [];
}
