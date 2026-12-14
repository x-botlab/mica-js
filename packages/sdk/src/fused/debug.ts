/**
 * Device-side and host-side debugging contracts and validation helpers (RFC 0033 / RFC 0034).
 */
import { MAX_TIME_PS, timePs } from '@mica-js/core';
import type { TimePs } from '@mica-js/core';
import type { Event } from '@mica-js/core/lifecycle';
import type {
  DebugAddressBits,
  DebugAddressSpace,
  DebugCapabilities,
  DebugEndianness,
  DebugExceptionFilter,
  ProgramReference,
} from '@mica-js/document/fused';
import { FusedRuntimeError } from './diagnostics.js';

/** Default virtual advance timeout for a single instruction step: 10 ms in picoseconds (RFC 0034). */
export const DEFAULT_DEBUG_STEP_MAX_WAIT_PS: TimePs = timePs(10_000_000_000);

/** Maximum number of bytes returned by a single `readMemory` call (RFC 0033). */
export const MAX_DEBUG_MEMORY_READ_BYTES = 1_048_576;

/** Maximum instruction count requested in a single `disassemble` call (RFC 0033). */
export const MAX_DEBUG_DISASSEMBLE_COUNT = 1024;

/** Bitfield slice within an architectural register (RFC 0033). */
export interface RegisterFieldDescriptor {
  readonly name: string;
  readonly bitOffset: number;
  readonly bitWidth: number;
  readonly description?: string;
}

/** Architectural register metadata exposed by a debuggable target (RFC 0033). */
export interface RegisterDescriptor {
  readonly id: string;
  readonly name: string;
  readonly bits: number;
  readonly role?: 'pc' | 'sp' | 'lr' | 'flags' | 'general' | 'system';
  readonly dwarfNumber?: number;
  readonly fields?: readonly RegisterFieldDescriptor[];
}

/** Named group of related registers (RFC 0033). */
export interface RegisterGroupDescriptor {
  readonly id: string;
  readonly title: string;
  readonly registers: readonly RegisterDescriptor[];
}

/** Machine instruction breakpoint request (RFC 0033). */
export interface MachineBreakpoint {
  readonly id: string;
  readonly address: number;
  readonly addressSpace?: string;
}

/** Device-verified machine breakpoint status (RFC 0033). */
export interface VerifiedBreakpoint {
  readonly id: string;
  readonly verified: boolean;
  readonly address: number;
  readonly addressSpace: string;
  readonly message?: string;
}

/** Execution summary of a paused or faulted debug target (RFC 0033). */
export interface DebugExecutionState {
  readonly pc: number;
  readonly sp?: number;
  readonly halted: boolean;
  readonly inIsr?: boolean;
}

/** Single disassembled instruction record (RFC 0033). */
export interface DisassembledInstruction {
  readonly address: number;
  readonly bytes: Uint8Array;
  readonly mnemonic: string;
  readonly operands: string;
}

/** Synchronous machine-level debug interface exported on `ModelInstance.debug` (RFC 0033). */
export interface ModelDebugTarget {
  describeRegisters(): readonly RegisterGroupDescriptor[];
  setBreakpoints(breakpoints: readonly MachineBreakpoint[]): readonly VerifiedBreakpoint[];
  setExceptionBreakpoints(filters: readonly string[]): void;
  armStep(mode: 'continue' | 'instruction'): void;
  halt(): void;
  resume(): void;
  getExecutionState(): DebugExecutionState;
  readRegisters(groupId?: string): Readonly<Record<string, number>>;
  readMemory(addressSpace: string, address: number, length: number): Uint8Array;
  disassemble(address: number, count: number): readonly DisassembledInstruction[];
}

/** Stable contract error codes for host debug operations (RFC 0033 / RFC 0034). */
export type DebugDiagnosticCode =
  | 'debug/unknown-target'
  | 'debug/unavailable-state'
  | 'debug/unsupported-capability'
  | 'debug/invalid-breakpoint'
  | 'debug/invalid-filter'
  | 'debug/invalid-address'
  | 'debug/invalid-options'
  | 'debug/disconnected'
  | 'debug/execution-failed';

/** Reason the whole board paused or stopped for debugging (RFC 0034). */
export type DebugStopReason =
  'breakpoint' | 'step' | 'software-breakpoint' | 'exception' | 'pause' | 'reset' | 'fault';

/** Static + session metadata describing one debuggable MCU/board instance (RFC 0034). */
export interface DebugTargetDescriptor {
  readonly instanceId: string;
  readonly designator?: string;
  readonly deviceId: string;
  readonly kind: 'machine';
  readonly architecture: string;
  readonly chip?: string;
  readonly endianness: DebugEndianness;
  readonly addressBits: DebugAddressBits;
  readonly programProperty?: string;
  readonly programRef?: ProgramReference;
  readonly programFingerprint?: string;
  readonly addressSpaces: readonly DebugAddressSpace[];
  readonly exceptionFilters: readonly DebugExceptionFilter[];
  readonly capabilities: DebugCapabilities;
  readonly registerGroups: readonly RegisterGroupDescriptor[];
}

/** Device-level stop notification or reset result (RFC 0034). */
export interface DebugStopEvent {
  readonly reason: DebugStopReason;
  readonly simTime: TimePs;
  readonly instanceId: string;
  readonly pc?: number;
  readonly hitBreakpointIds?: readonly string[];
  readonly detail?: string;
}

/** Device-level resume notification (RFC 0034). */
export interface DebugContinueEvent {
  readonly instanceId: string;
  readonly simTime: TimePs;
}

/** Options controlling `IWorkbenchDebugService.stepInstruction` (RFC 0034). */
export interface DebugStepOptions {
  /** Maximum virtual advance window in picoseconds; defaults to `10_000_000_000` (10 ms). */
  readonly maxWaitPs?: TimePs;
}

/** Options controlling `IWorkbenchDebugService.reset` (RFC 0034). */
export interface DebugResetOptions {
  /** When `true`, the target chip remains halted after reset; defaults to `false`. */
  readonly halt?: boolean;
}

/** Outcome returned by `IWorkbenchDebugService.stepInstruction` (RFC 0034). */
export type DebugStepResult =
  | { readonly outcome: 'stopped'; readonly simTime: TimePs; readonly stop: DebugStopEvent }
  | { readonly outcome: 'waiting'; readonly simTime: TimePs };

/** Strongly-typed host-facing machine debug service (RFC 0034). */
export interface IWorkbenchDebugService {
  getTargets(): readonly DebugTargetDescriptor[];
  readonly onDidChangeTargets: Event<readonly DebugTargetDescriptor[]>;
  readonly onDidStop: Event<DebugStopEvent>;
  readonly onDidContinue: Event<DebugContinueEvent>;
  setBreakpoints(
    instanceId: string,
    breakpoints: readonly MachineBreakpoint[],
  ): Promise<readonly VerifiedBreakpoint[]>;
  setExceptionBreakpoints(instanceId: string, filters: readonly string[]): Promise<void>;
  pause(instanceId: string): Promise<DebugStopEvent>;
  continue(instanceId: string): Promise<void>;
  stepInstruction(instanceId: string, options?: DebugStepOptions): Promise<DebugStepResult>;
  reset(instanceId: string, options?: DebugResetOptions): Promise<DebugStopEvent | undefined>;
  getExecutionState(instanceId: string): Promise<DebugExecutionState>;
  readRegisters(instanceId: string, groupId?: string): Promise<Readonly<Record<string, number>>>;
  readMemory(
    instanceId: string,
    addressSpace: string,
    address: number,
    length: number,
  ): Promise<Uint8Array>;
  disassemble(
    instanceId: string,
    address: number,
    count: number,
  ): Promise<readonly DisassembledInstruction[]>;
}

const TARGET_METHODS: readonly (keyof ModelDebugTarget)[] = [
  'describeRegisters',
  'setBreakpoints',
  'setExceptionBreakpoints',
  'armStep',
  'halt',
  'resume',
  'getExecutionState',
  'readRegisters',
  'readMemory',
  'disassemble',
];

const REGISTER_ROLES = new Set(['pc', 'sp', 'lr', 'flags', 'general', 'system']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates that `raw` implements every required {@link ModelDebugTarget} method and binds calls
 * to `raw` so custom adapters stay safe regardless of destructuring.
 */
export function validateModelDebugTargetShape(instanceId: string, raw: unknown): ModelDebugTarget {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`Model ${instanceId} exports a non-object "debug" target.`);
  }
  const candidate = raw as Record<string, unknown>;
  for (const method of TARGET_METHODS) {
    if (typeof candidate[method] !== 'function') {
      throw new Error(`Model ${instanceId} debug target must implement method "${method}".`);
    }
  }
  return Object.freeze({
    describeRegisters: () =>
      (candidate['describeRegisters'] as ModelDebugTarget['describeRegisters']).call(raw),
    setBreakpoints: (breakpoints: readonly MachineBreakpoint[]) =>
      (candidate['setBreakpoints'] as ModelDebugTarget['setBreakpoints']).call(raw, breakpoints),
    setExceptionBreakpoints: (filters: readonly string[]) =>
      (candidate['setExceptionBreakpoints'] as ModelDebugTarget['setExceptionBreakpoints']).call(
        raw,
        filters,
      ),
    armStep: (mode: 'continue' | 'instruction') =>
      (candidate['armStep'] as ModelDebugTarget['armStep']).call(raw, mode),
    halt: () => (candidate['halt'] as ModelDebugTarget['halt']).call(raw),
    resume: () => (candidate['resume'] as ModelDebugTarget['resume']).call(raw),
    getExecutionState: () =>
      (candidate['getExecutionState'] as ModelDebugTarget['getExecutionState']).call(raw),
    readRegisters: (groupId?: string) =>
      groupId === undefined
        ? (candidate['readRegisters'] as ModelDebugTarget['readRegisters']).call(raw)
        : (candidate['readRegisters'] as ModelDebugTarget['readRegisters']).call(raw, groupId),
    readMemory: (addressSpace: string, address: number, length: number) =>
      (candidate['readMemory'] as ModelDebugTarget['readMemory']).call(
        raw,
        addressSpace,
        address,
        length,
      ),
    disassemble: (address: number, count: number) =>
      (candidate['disassemble'] as ModelDebugTarget['disassemble']).call(raw, address, count),
  });
}

/** Validates and deeply freezes the register group descriptors returned by `describeRegisters()`. */
export function snapshotRegisterGroups(
  instanceId: string,
  raw: unknown,
): readonly RegisterGroupDescriptor[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Debug target ${instanceId} describeRegisters() must return an array.`);
  }
  const seenGroupIds = new Set<string>();
  const groups: RegisterGroupDescriptor[] = [];
  for (const rawGroup of raw) {
    if (!isPlainRecord(rawGroup)) {
      throw new Error(`Register group of ${instanceId} must be an object.`);
    }
    const id = rawGroup['id'];
    const title = rawGroup['title'];
    const rawRegisters = rawGroup['registers'];
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`Register group id of ${instanceId} must be a non-empty string.`);
    }
    if (seenGroupIds.has(id)) {
      throw new Error(`Duplicate register group id "${id}" on ${instanceId}.`);
    }
    seenGroupIds.add(id);
    if (typeof title !== 'string' || title.length === 0) {
      throw new Error(`Register group "${id}" of ${instanceId} must have a non-empty title.`);
    }
    if (!Array.isArray(rawRegisters)) {
      throw new Error(`Register group "${id}" of ${instanceId} must declare a registers array.`);
    }
    const seenRegisterIds = new Set<string>();
    const registers: RegisterDescriptor[] = [];
    for (const rawReg of rawRegisters) {
      if (!isPlainRecord(rawReg)) {
        throw new Error(`Register entry in "${id}" of ${instanceId} must be an object.`);
      }
      const regId = rawReg['id'];
      const regName = rawReg['name'];
      const bits = rawReg['bits'];
      const role = rawReg['role'];
      const dwarfNumber = rawReg['dwarfNumber'];
      const rawFields = rawReg['fields'];
      if (typeof regId !== 'string' || regId.length === 0) {
        throw new Error(`Register id in "${id}" of ${instanceId} must be a non-empty string.`);
      }
      if (seenRegisterIds.has(regId)) {
        throw new Error(`Duplicate register id "${regId}" in group "${id}" of ${instanceId}.`);
      }
      seenRegisterIds.add(regId);
      if (typeof regName !== 'string' || regName.length === 0) {
        throw new Error(`Register "${regId}" of ${instanceId} must have a non-empty name.`);
      }
      if (typeof bits !== 'number' || !Number.isSafeInteger(bits) || bits <= 0) {
        throw new Error(
          `Register "${regId}" bits of ${instanceId} must be a positive safe integer.`,
        );
      }
      if (role !== undefined && (typeof role !== 'string' || !REGISTER_ROLES.has(role))) {
        throw new Error(`Register "${regId}" of ${instanceId} has invalid role ${String(role)}.`);
      }
      if (
        dwarfNumber !== undefined &&
        (typeof dwarfNumber !== 'number' || !Number.isSafeInteger(dwarfNumber) || dwarfNumber < 0)
      ) {
        throw new Error(
          `Register "${regId}" dwarfNumber of ${instanceId} must be a non-negative safe integer.`,
        );
      }
      let fields: readonly RegisterFieldDescriptor[] | undefined;
      if (rawFields !== undefined) {
        if (!Array.isArray(rawFields)) {
          throw new Error(`Register "${regId}" fields of ${instanceId} must be an array.`);
        }
        const clonedFields: RegisterFieldDescriptor[] = [];
        for (const rawField of rawFields) {
          if (!isPlainRecord(rawField)) {
            throw new Error(
              `Field entry in register "${regId}" of ${instanceId} must be an object.`,
            );
          }
          const fieldName = rawField['name'];
          const bitOffset = rawField['bitOffset'];
          const bitWidth = rawField['bitWidth'];
          const description = rawField['description'];
          if (typeof fieldName !== 'string' || fieldName.length === 0) {
            throw new Error(
              `Register field name in "${regId}" of ${instanceId} must be a non-empty string.`,
            );
          }
          if (typeof bitOffset !== 'number' || !Number.isSafeInteger(bitOffset) || bitOffset < 0) {
            throw new Error(
              `Field "${fieldName}" bitOffset in "${regId}" of ${instanceId} must be a non-negative safe integer.`,
            );
          }
          if (
            typeof bitWidth !== 'number' ||
            !Number.isSafeInteger(bitWidth) ||
            bitWidth <= 0 ||
            bitOffset + bitWidth > bits
          ) {
            throw new Error(
              `Field "${fieldName}" bitWidth in "${regId}" of ${instanceId} is out of register bounds.`,
            );
          }
          if (description !== undefined && typeof description !== 'string') {
            throw new Error(
              `Field "${fieldName}" description in "${regId}" of ${instanceId} must be a string.`,
            );
          }
          clonedFields.push(
            Object.freeze({
              name: fieldName,
              bitOffset,
              bitWidth,
              ...(description === undefined ? {} : { description }),
            }),
          );
        }
        fields = Object.freeze(clonedFields);
      }
      const validatedRole = role as NonNullable<RegisterDescriptor['role']> | undefined;
      registers.push(
        Object.freeze({
          id: regId,
          name: regName,
          bits,
          ...(validatedRole === undefined ? {} : { role: validatedRole }),
          ...(dwarfNumber === undefined ? {} : { dwarfNumber }),
          ...(fields === undefined ? {} : { fields }),
        }),
      );
    }
    groups.push(Object.freeze({ id, title, registers: Object.freeze(registers) }));
  }
  return Object.freeze(groups);
}

/** Returns the declared default address space (or the first declared space when none is marked default). */
export function defaultAddressSpaceOf(
  addressSpaces: readonly DebugAddressSpace[],
): DebugAddressSpace {
  return addressSpaces.find((space) => space.default === true) ?? addressSpaces[0]!;
}

/** Validates incoming breakpoints and fills omitted `addressSpace` with the target's default space. */
export function normalizeBreakpoints(
  descriptor: DebugTargetDescriptor,
  breakpoints: unknown,
): readonly (MachineBreakpoint & { readonly addressSpace: string })[] {
  if (!Array.isArray(breakpoints)) {
    throw new FusedRuntimeError(
      'debug/invalid-breakpoint',
      'Breakpoints must be provided as an array.',
      descriptor.instanceId,
    );
  }
  const spaceIds = new Set(descriptor.addressSpaces.map((space) => space.id));
  const defaultSpaceId = defaultAddressSpaceOf(descriptor.addressSpaces).id;
  const seenIds = new Set<string>();
  const normalized: (MachineBreakpoint & { readonly addressSpace: string })[] = [];

  for (const raw of breakpoints) {
    if (!isPlainRecord(raw)) {
      throw new FusedRuntimeError(
        'debug/invalid-breakpoint',
        'Each breakpoint entry must be an object.',
        descriptor.instanceId,
      );
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'id' && key !== 'address' && key !== 'addressSpace') {
        throw new FusedRuntimeError(
          'debug/invalid-breakpoint',
          `Unknown breakpoint field "${key}".`,
          descriptor.instanceId,
        );
      }
    }
    const id = raw['id'];
    const address = raw['address'];
    const rawSpace = raw['addressSpace'];
    if (typeof id !== 'string' || id.length === 0) {
      throw new FusedRuntimeError(
        'debug/invalid-breakpoint',
        'Breakpoint id must be a non-empty string.',
        descriptor.instanceId,
      );
    }
    if (seenIds.has(id)) {
      throw new FusedRuntimeError(
        'debug/invalid-breakpoint',
        `Duplicate breakpoint id "${id}".`,
        descriptor.instanceId,
      );
    }
    seenIds.add(id);
    if (typeof address !== 'number' || !Number.isSafeInteger(address) || address < 0) {
      throw new FusedRuntimeError(
        'debug/invalid-breakpoint',
        `Breakpoint "${id}" address must be a non-negative safe integer.`,
        descriptor.instanceId,
      );
    }
    const addressSpace = rawSpace === undefined ? defaultSpaceId : rawSpace;
    if (typeof addressSpace !== 'string' || !spaceIds.has(addressSpace)) {
      throw new FusedRuntimeError(
        'debug/invalid-breakpoint',
        `Breakpoint "${id}" references unknown addressSpace ${JSON.stringify(rawSpace)}.`,
        descriptor.instanceId,
      );
    }
    normalized.push(Object.freeze({ id, address, addressSpace }));
  }
  return Object.freeze(normalized);
}

/** Validates and snapshots verified breakpoint statuses returned by a device target. */
export function snapshotVerifiedBreakpoints(
  instanceId: string,
  expected: readonly MachineBreakpoint[],
  raw: unknown,
): readonly VerifiedBreakpoint[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Debug target ${instanceId} setBreakpoints() must return an array.`);
  }
  if (raw.length !== expected.length) {
    throw new Error(
      `Debug target ${instanceId} setBreakpoints() returned ${raw.length} entries for ${expected.length} breakpoints.`,
    );
  }
  const expectedIds = new Set(expected.map((bp) => bp.id));
  const result: VerifiedBreakpoint[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      throw new Error(`Verified breakpoint of ${instanceId} must be an object.`);
    }
    const id = entry['id'];
    const verified = entry['verified'];
    const address = entry['address'];
    const addressSpace = entry['addressSpace'];
    const message = entry['message'];
    if (typeof id !== 'string' || !expectedIds.has(id) || seen.has(id)) {
      throw new Error(
        `Verified breakpoint of ${instanceId} has unexpected or duplicate id ${String(id)}.`,
      );
    }
    seen.add(id);
    if (typeof verified !== 'boolean') {
      throw new Error(`Verified breakpoint "${id}" of ${instanceId} missing boolean "verified".`);
    }
    if (typeof address !== 'number' || !Number.isSafeInteger(address) || address < 0) {
      throw new Error(`Verified breakpoint "${id}" of ${instanceId} has invalid "address".`);
    }
    if (typeof addressSpace !== 'string' || addressSpace.length === 0) {
      throw new Error(`Verified breakpoint "${id}" of ${instanceId} has invalid "addressSpace".`);
    }
    if (message !== undefined && typeof message !== 'string') {
      throw new Error(`Verified breakpoint "${id}" of ${instanceId} has non-string "message".`);
    }
    result.push(
      Object.freeze({
        id,
        verified,
        address,
        addressSpace,
        ...(message === undefined ? {} : { message }),
      }),
    );
  }
  return Object.freeze(result);
}

/** Validates and deduplicates requested exception filter IDs against the target descriptor. */
export function normalizeExceptionFilters(
  descriptor: DebugTargetDescriptor,
  filters: unknown,
): readonly string[] {
  if (!Array.isArray(filters)) {
    throw new FusedRuntimeError(
      'debug/invalid-filter',
      'Exception filters must be an array of filter ids.',
      descriptor.instanceId,
    );
  }
  const declared = new Set(descriptor.exceptionFilters.map((filter) => filter.id));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of filters) {
    if (typeof item !== 'string' || !declared.has(item)) {
      throw new FusedRuntimeError(
        'debug/invalid-filter',
        `Unknown exception filter ${JSON.stringify(item)} for target "${descriptor.instanceId}".`,
        descriptor.instanceId,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return Object.freeze(result);
}

/** Validates `readMemory` space, bounds and single-read size limit (RFC 0033 / RFC 0034). */
export function validateMemoryRead(
  descriptor: DebugTargetDescriptor,
  addressSpace: unknown,
  address: unknown,
  length: unknown,
): void {
  if (typeof addressSpace !== 'string') {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      'Address space must be a string.',
      descriptor.instanceId,
    );
  }
  const space = descriptor.addressSpaces.find((entry) => entry.id === addressSpace);
  if (space === undefined) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      `Unknown address space ${JSON.stringify(addressSpace)} on "${descriptor.instanceId}".`,
      descriptor.instanceId,
    );
  }
  if (typeof address !== 'number' || !Number.isSafeInteger(address) || address < 0) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      'Memory address must be a non-negative safe integer.',
      descriptor.instanceId,
    );
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      'Memory read length must be a non-negative safe integer.',
      descriptor.instanceId,
    );
  }
  if (length > MAX_DEBUG_MEMORY_READ_BYTES) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      `Memory read length ${length} exceeds the limit of ${MAX_DEBUG_MEMORY_READ_BYTES} bytes.`,
      descriptor.instanceId,
    );
  }
  const end = space.start + space.size;
  if (address < space.start || !Number.isSafeInteger(address + length) || address + length > end) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      `Memory range [${address}, ${address} + ${length}) is outside "${addressSpace}" [${space.start}, ${end}).`,
      descriptor.instanceId,
    );
  }
}

/** Validates `disassemble` start address and count limit (RFC 0033 / RFC 0034). */
export function validateDisassembleArgs(
  descriptor: DebugTargetDescriptor,
  address: unknown,
  count: unknown,
): void {
  if (typeof address !== 'number' || !Number.isSafeInteger(address) || address < 0) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      'Disassembly address must be a non-negative safe integer.',
      descriptor.instanceId,
    );
  }
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > MAX_DEBUG_DISASSEMBLE_COUNT
  ) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      `Disassembly count must be between 0 and ${MAX_DEBUG_DISASSEMBLE_COUNT}.`,
      descriptor.instanceId,
    );
  }
  const space = defaultAddressSpaceOf(descriptor.addressSpaces);
  const end = space.start + space.size;
  if (address < space.start || (count === 0 ? address > end : address >= end)) {
    throw new FusedRuntimeError(
      'debug/invalid-address',
      `Disassembly address ${address} is outside default space "${space.id}" [${space.start}, ${end}).`,
      descriptor.instanceId,
    );
  }
}

/** Validates `stepInstruction` options and returns resolved `maxWaitPs`. */
export function validateStepOptions(options: unknown): TimePs {
  if (options === undefined) {
    return DEFAULT_DEBUG_STEP_MAX_WAIT_PS;
  }
  if (!isPlainRecord(options)) {
    throw new FusedRuntimeError('debug/invalid-options', 'DebugStepOptions must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'maxWaitPs') {
      throw new FusedRuntimeError(
        'debug/invalid-options',
        `Unknown DebugStepOptions field "${key}".`,
      );
    }
  }
  const maxWaitPs = options['maxWaitPs'];
  if (maxWaitPs === undefined) {
    return DEFAULT_DEBUG_STEP_MAX_WAIT_PS;
  }
  if (
    typeof maxWaitPs !== 'number' ||
    !Number.isSafeInteger(maxWaitPs) ||
    maxWaitPs <= 0 ||
    maxWaitPs > MAX_TIME_PS
  ) {
    throw new FusedRuntimeError(
      'debug/invalid-options',
      `stepInstruction maxWaitPs must be a positive safe integer <= ${MAX_TIME_PS}.`,
    );
  }
  return timePs(maxWaitPs);
}

/** Validates `reset` options and returns resolved `{ halt }`. */
export function validateResetOptions(options: unknown): { readonly halt: boolean } {
  if (options === undefined) {
    return { halt: false };
  }
  if (!isPlainRecord(options)) {
    throw new FusedRuntimeError('debug/invalid-options', 'DebugResetOptions must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'halt') {
      throw new FusedRuntimeError(
        'debug/invalid-options',
        `Unknown DebugResetOptions field "${key}".`,
      );
    }
  }
  const halt = options['halt'];
  if (halt !== undefined && typeof halt !== 'boolean') {
    throw new FusedRuntimeError(
      'debug/invalid-options',
      'DebugResetOptions "halt" must be a boolean.',
    );
  }
  return { halt: halt ?? false };
}

/** Validates and snapshots the execution state returned by a target. */
export function snapshotExecutionState(instanceId: string, raw: unknown): DebugExecutionState {
  if (!isPlainRecord(raw)) {
    throw new Error(`Debug target ${instanceId} getExecutionState() must return an object.`);
  }
  const pc = raw['pc'];
  const sp = raw['sp'];
  const halted = raw['halted'];
  const inIsr = raw['inIsr'];
  if (typeof pc !== 'number' || !Number.isSafeInteger(pc) || pc < 0) {
    throw new Error(
      `Debug target ${instanceId} execution state "pc" must be a non-negative safe integer.`,
    );
  }
  if (sp !== undefined && (typeof sp !== 'number' || !Number.isSafeInteger(sp) || sp < 0)) {
    throw new Error(
      `Debug target ${instanceId} execution state "sp" must be a non-negative safe integer.`,
    );
  }
  if (typeof halted !== 'boolean') {
    throw new Error(`Debug target ${instanceId} execution state "halted" must be a boolean.`);
  }
  if (inIsr !== undefined && typeof inIsr !== 'boolean') {
    throw new Error(`Debug target ${instanceId} execution state "inIsr" must be a boolean.`);
  }
  return Object.freeze({
    pc,
    ...(sp === undefined ? {} : { sp }),
    halted,
    ...(inIsr === undefined ? {} : { inIsr }),
  });
}

/** Validates and copies register values returned by `readRegisters()`. */
export function snapshotRegisterValues(
  instanceId: string,
  raw: unknown,
): Readonly<Record<string, number>> {
  if (!isPlainRecord(raw)) {
    throw new Error(`Debug target ${instanceId} readRegisters() must return an object.`);
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Register "${key}" value on ${instanceId} must be a finite number.`);
    }
    out[key] = value;
  }
  return Object.freeze(out);
}

/** Validates and copies disassembled instructions returned by `disassemble()`. */
export function snapshotDisassembly(
  instanceId: string,
  maxCount: number,
  raw: unknown,
): readonly DisassembledInstruction[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Debug target ${instanceId} disassemble() must return an array.`);
  }
  if (raw.length > maxCount) {
    throw new Error(
      `Debug target ${instanceId} disassemble() returned ${raw.length} entries exceeding count ${maxCount}.`,
    );
  }
  const out: DisassembledInstruction[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      throw new Error(`Disassembled instruction of ${instanceId} must be an object.`);
    }
    const address = entry['address'];
    const bytes = entry['bytes'];
    const mnemonic = entry['mnemonic'];
    const operands = entry['operands'];
    if (typeof address !== 'number' || !Number.isSafeInteger(address) || address < 0) {
      throw new Error(
        `Disassembled instruction address of ${instanceId} must be a non-negative safe integer.`,
      );
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1) {
      throw new Error(
        `Disassembled instruction at ${address} of ${instanceId} must provide non-empty bytes.`,
      );
    }
    if (typeof mnemonic !== 'string' || mnemonic.length === 0) {
      throw new Error(
        `Disassembled instruction at ${address} of ${instanceId} must provide a non-empty mnemonic.`,
      );
    }
    if (typeof operands !== 'string') {
      throw new Error(
        `Disassembled instruction at ${address} of ${instanceId} must provide a string operands field.`,
      );
    }
    out.push(
      Object.freeze({
        address,
        bytes: bytes.slice(),
        mnemonic,
        operands,
      }),
    );
  }
  return Object.freeze(out);
}

/** Creates an immutable snapshot of a document `ProgramReference`. */
export function cloneProgramReference(reference: ProgramReference): ProgramReference {
  if (reference.mode === 'project') {
    return Object.freeze({
      mode: 'project' as const,
      projectId: reference.projectId,
      ...(reference.name === undefined ? {} : { name: reference.name }),
      ...(reference.addressSpace === undefined ? {} : { addressSpace: reference.addressSpace }),
      ...(reference.loadAddress === undefined ? {} : { loadAddress: reference.loadAddress }),
    });
  }
  if (reference.mode === 'package') {
    return Object.freeze({
      mode: 'package' as const,
      src: reference.src,
      ...(reference.addressSpace === undefined ? {} : { addressSpace: reference.addressSpace }),
      ...(reference.loadAddress === undefined ? {} : { loadAddress: reference.loadAddress }),
    });
  }
  return Object.freeze({
    mode: 'asset' as const,
    assetId: reference.assetId,
    name: reference.name,
    ...(reference.addressSpace === undefined ? {} : { addressSpace: reference.addressSpace }),
    ...(reference.loadAddress === undefined ? {} : { loadAddress: reference.loadAddress }),
  });
}
