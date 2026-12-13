import {
  FusedRuntimeError,
  type DebugDiagnosticCode,
  type DisassembledInstruction,
} from '@mica-js/sdk/fused';

const DEBUG_WIRE_ERROR = 'Scene3DDebugWireError';

interface DebugWireErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly instanceId?: string;
}

function isDebugCode(code: string): code is DebugDiagnosticCode | 'runtime/unavailable-state' {
  return (
    code.startsWith('debug/') ||
    code === 'runtime/unavailable-state' ||
    code === 'runtime/model-failed' ||
    code === 'runtime/invalid-time' ||
    code === 'model/disconnected'
  );
}

/** Encodes a structured runtime/debug error so `.code` and `.instanceId` survive RPC. */
export function toDebugWireError(cause: unknown): Error {
  if (cause instanceof Error && cause.name === DEBUG_WIRE_ERROR) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const code =
    cause !== null && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : 'debug/execution-failed';
  const instanceId =
    cause !== null &&
    typeof cause === 'object' &&
    'instanceId' in cause &&
    typeof cause.instanceId === 'string'
      ? cause.instanceId
      : undefined;
  const payload: DebugWireErrorPayload = {
    code,
    message,
    ...(instanceId === undefined ? {} : { instanceId }),
  };
  return Object.assign(new Error(JSON.stringify(payload)), { name: DEBUG_WIRE_ERROR });
}

/** Rebuilds a structured `FusedRuntimeError` from an RPC rejection. */
export function fromDebugWireError(cause: unknown): Error {
  if (cause instanceof FusedRuntimeError) return cause;
  if (cause instanceof Error && cause.name === DEBUG_WIRE_ERROR) {
    try {
      const parsed = JSON.parse(cause.message) as Partial<DebugWireErrorPayload>;
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        const code = isDebugCode(parsed.code) ? parsed.code : 'debug/execution-failed';
        return new FusedRuntimeError(code, parsed.message, parsed.instanceId);
      }
    } catch {
      /* Fall through to generic debug error. */
    }
  }
  return cause instanceof Error ? cause : new Error(String(cause));
}

export async function wrapDebugRpcCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw toDebugWireError(cause);
  }
}

export async function unwrapDebugRpcCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw fromDebugWireError(cause);
  }
}

function transferableBuffer(value: unknown): ArrayBuffer | undefined {
  if (!(value instanceof Uint8Array)) return undefined;
  if (!(value.buffer instanceof ArrayBuffer)) return undefined;
  if (value.byteOffset !== 0 || value.byteLength !== value.buffer.byteLength) return undefined;
  return value.buffer;
}

/** Extracts transferable buffers for `readMemory` and `disassemble` over RPC. */
export function transferDebugResult(member: string, value: unknown): Transferable[] {
  if (member === 'readMemory') {
    const buffer = transferableBuffer(value);
    return buffer === undefined ? [] : [buffer];
  }
  if (member === 'disassemble' && Array.isArray(value)) {
    const buffers = new Set<Transferable>();
    for (const entry of value as readonly DisassembledInstruction[]) {
      const buffer = transferableBuffer(entry?.bytes);
      if (buffer !== undefined) buffers.add(buffer);
    }
    return [...buffers];
  }
  return [];
}
