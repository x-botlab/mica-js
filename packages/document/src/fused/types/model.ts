/**
 * Public model interface declared by a unified device manifest (RFC 0021).
 *
 * The value domain is the MessagePack subset of RFC 0021: `null`, boolean, finite binary64
 * numbers, strings, bytes, arrays and plain string-keyed objects without cycles.
 */

/** A value exchanged with a device model (RFC 0021). */
export type Value =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | readonly Value[]
  | { readonly [key: string]: Value };

/** Payload type of a model parameter, result or event (RFC 0021). */
export type ValueType =
  | { readonly type: 'null' | 'boolean' | 'number' | 'string' | 'binary' }
  | { readonly type: 'array'; readonly items: ValueType }
  | {
      readonly type: 'object';
      readonly properties: Readonly<Record<string, ValueType>>;
      readonly optional?: readonly string[];
      readonly additionalProperties?: ValueType;
    }
  | { readonly ref: string };

/** One declared model method (RFC 0021). */
export interface MethodDefinition {
  readonly params: ValueType;
  readonly returns: ValueType;
}

/**
 * The `model` object of a unified device manifest (RFC 0020 / RFC 0021).
 *
 * `types` declares the public payload type names that `ref` addresses, `methods` and `events`
 * declare the instance interface the model entry must implement.
 */
export type ModelKind = 'device' | 'composite';

/** Byte order of a debuggable machine target (RFC 0033). */
export type DebugEndianness = 'little' | 'big';

/** Supported machine address widths in bits (RFC 0033). */
export type DebugAddressBits = 16 | 32 | 53;

/** Declared address space exposed for machine-level debugging (RFC 0033). */
export interface DebugAddressSpace {
  readonly id: string;
  readonly title?: string;
  readonly start: number;
  readonly size: number;
  readonly default?: boolean;
}

/** Declared exception/trap filter for machine-level debugging (RFC 0033). */
export interface DebugExceptionFilter {
  readonly id: string;
  readonly title: string;
  readonly default?: boolean;
}

/** Static debug capability flags declared by a device manifest (RFC 0033). */
export interface DebugCapabilities {
  readonly breakpoints: boolean;
  readonly stepInstruction: boolean;
  readonly exceptionBreakpoints: boolean;
  readonly disassembly: boolean;
}

/** Static debug metadata declared at `model.debug` in a device manifest (RFC 0033). */
export interface ModelDebugDeclaration {
  readonly kind: 'machine';
  readonly architecture: string;
  readonly chip?: string;
  readonly programProperty?: string;
  readonly endianness: DebugEndianness;
  readonly addressBits: DebugAddressBits;
  readonly addressSpaces: readonly DebugAddressSpace[];
  readonly exceptionFilters?: readonly DebugExceptionFilter[];
  readonly capabilities: DebugCapabilities;
}

export interface ModelDefinition {
  /** Package-root relative `.js` path of the model entry. */
  readonly entry: string;
  readonly kind?: ModelKind;
  readonly types?: Readonly<Record<string, ValueType>>;
  readonly methods?: Readonly<Record<string, MethodDefinition>>;
  readonly events?: Readonly<Record<string, ValueType>>;
  readonly debug?: ModelDebugDeclaration;
}
