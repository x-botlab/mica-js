import { BuildError, fail, snapshot } from './errors.js';
import { blockSchema, builtins, deviceSchema, loads, numeric, stores } from './schema.js';
import { sameIR, structuralDigest } from './structure.js';
import type {
  BlockIR,
  ComputationIR,
  ConstantIR,
  DeclarationIR,
  DeviceIR,
  Diagnostic,
  DiagnosticPhase,
  InputPath,
  Located,
  MatchPatternIR,
  MemoryRefIR,
  OperationIR,
  ParameterIR,
  PinRefIR,
  RegionIR,
  ResultIR,
  ValueRegionIR,
  ValueTypeIR,
} from './ir.js';

type FunctionDeclaration = Extract<DeclarationIR, { kind: 'function' }>;
type ReactionDeclaration = Extract<DeclarationIR, { kind: 'reaction' }>;
type RecordDeclaration = Extract<DeclarationIR, { kind: 'record' }>;

type VType = ValueTypeIR;
type Facts = Map<string, boolean>;
interface Info {
  type: VType;
  key: string;
  yes?: Facts | undefined;
  no?: Facts | undefined;
  none?: boolean;
}
interface Slot {
  type: VType;
  value: Info;
}
interface State {
  facts: Facts | undefined;
  locals: Map<number, Slot> | undefined;
}
interface Flow {
  normal?: State;
  breaks: State[];
  continues: State[];
  yielded: Info[];
  yieldStates: State[];
}
type Mode = 'creation' | 'initial' | 'pure' | 'sync' | 'process' | 'reaction' | 'jit';
interface Context {
  mode: Mode;
  params: readonly ParameterIR[];
  returns?: VType;
  valueRegion?: VType;
  loop: number;
  results: Map<number, Info>;
  visibleResults: number[];
  resultIds: Set<number>;
  localIds: Set<number>;
  reaction?: ReactionDeclaration;
  tail: boolean;
  finalInstruction: boolean;
  computation: boolean;
  effectIssue: boolean;
  callees?: Set<string>;
}
const numberType: VType = { kind: 'number' },
  boolType: VType = { kind: 'bool' },
  stringType: VType = { kind: 'string' };
const bytesType: VType = { kind: 'bytes' },
  intentType: VType = { kind: 'intent' },
  sampleType: VType = { kind: 'sample' };
const reserved = new Set([
  'device',
  'default',
  'const',
  'let',
  'enum',
  'record',
  'state',
  'derived',
  'pin',
  'memory',
  'fn',
  'pure',
  'process',
  'on',
  'reaction',
  'as',
  'capture',
  'if',
  'else',
  'match',
  'while',
  'loop',
  'break',
  'continue',
  'return',
  'await',
  'assert',
  'redirect',
  'true',
  'false',
  'none',
  'start',
  'number',
  'bool',
  'string',
  'bytes',
  'sample',
  'intent',
  'NaN',
  'Infinity',
  ...Object.keys(builtins),
  ...numeric,
  ...loads,
  ...stores,
  'resistor',
  'copyBytes',
  'now',
  'random',
  'ticks',
]);
export function sameType(a: unknown, b: unknown): boolean {
  const left = a as Record<string, unknown> | null | undefined;
  const right = b as Record<string, unknown> | null | undefined;
  return (
    left?.kind === right?.kind &&
    (left?.kind === 'optional'
      ? sameType(left.inner, right?.inner)
      : left?.kind === 'enum' || left?.kind === 'record'
        ? left.name === right?.name
        : true)
  );
}
function inner(t: VType): Exclude<VType, { kind: 'optional' }> {
  return t.kind === 'optional' ? t.inner : t;
}
function comparable(t: VType): boolean {
  return inner(t).kind !== 'intent';
}
function copy(s: State): State {
  return {
    facts: s.facts && s.facts.size > 0 ? new Map(s.facts) : undefined,
    locals: s.locals && s.locals.size > 0 ? new Map(s.locals) : undefined,
  };
}
function setFact(s: State, key: string, value: boolean): void {
  s.facts ??= new Map();
  s.facts.set(key, value);
}
function setLocal(s: State, id: number, slot: Slot): void {
  s.locals ??= new Map();
  s.locals.set(id, slot);
}
function intersect(maps: (Facts | undefined)[]): Facts | undefined {
  const first = maps[0];
  if (!first || first.size === 0) return undefined;
  let out: Facts | undefined;
  for (const [k, v] of first) {
    let keep = true;
    for (let i = 1; i < maps.length; i++) {
      if (maps[i]?.get(k) !== v) {
        keep = false;
        break;
      }
    }
    if (keep) {
      out ??= new Map();
      out.set(k, v);
    }
  }
  return out;
}
/**
 * 派生值身份的规范驻留表。
 *
 * join 曾经把候选值的完整 key 拼进自己的 key，而候选值本身又可能是 join；同一个 local
 * 顺序经过多层分支合流时，父 key 会在每一层被复制进两个子 key，字符串随合法 IR 的层数
 * 指数增长。这里按结构驻留：每遇到一种新结构分配一个小整数身份，相同结构复用同一身份。
 * 这是精确的结构相等，不是哈希、截断或关闭校验，因此 proof 别名与旧 key 语义一致。
 */
class Identities {
  private next = 0;
  private readonly byKey = new Map<string, number>();
  private readonly joins = new Map<string, string>();
  private readonly fields = new Map<string, Map<string, string>>();
  private id(key: string): number {
    let id = this.byKey.get(key);
    if (id === undefined) {
      id = this.byKey.size;
      this.byKey.set(key, id);
    }
    return id;
  }
  private fresh(kind: 'join' | 'field'): string {
    return `${kind}:${this.next++}`;
  }
  join(local: number, candidates: readonly string[]): string {
    const cache = `${local}:${candidates.map((key) => this.id(key)).join(',')}`;
    let key = this.joins.get(cache);
    if (key === undefined) {
      key = this.fresh('join');
      this.joins.set(cache, key);
    }
    return key;
  }
  field(value: string, field: string): string {
    let fields = this.fields.get(value);
    if (!fields) {
      fields = new Map();
      this.fields.set(value, fields);
    }
    let key = fields.get(field);
    if (key === undefined) {
      key = this.fresh('field');
      fields.set(field, key);
    }
    return key;
  }
}
function pruneLocals(state: State | undefined, visible: Map<number, Slot> | undefined): void {
  if (!state || !state.locals || state.locals.size === 0) return;
  if (!visible || visible.size === 0) {
    state.locals = undefined;
    return;
  }
  if (state.locals.size === visible.size) {
    let same = true;
    for (const id of state.locals.keys()) {
      if (!visible.has(id)) {
        same = false;
        break;
      }
    }
    if (same) return;
  }
  for (const id of state.locals.keys()) if (!visible.has(id)) state.locals.delete(id);
}
function lexical(flow: Flow, visible: Map<number, Slot> | undefined): Flow {
  pruneLocals(flow.normal, visible);
  for (let i = 0; i < flow.breaks.length; i++) pruneLocals(flow.breaks[i], visible);
  for (let i = 0; i < flow.continues.length; i++) pruneLocals(flow.continues[i], visible);
  for (let i = 0; i < flow.yieldStates.length; i++) pruneLocals(flow.yieldStates[i], visible);
  return flow;
}
function merge(states: State[], identities: Identities): State | undefined {
  if (!states.length) return undefined;
  if (states.length === 1) return copy(states[0]!);
  const out = copy(states[0]!);
  out.facts = intersect(states.map((s) => s.facts));
  if (!out.locals || out.locals.size === 0) return out;
  for (const [id, slot] of out.locals) {
    let missing = false;
    let differs = false;
    for (let i = 1; i < states.length; i++) {
      const c = states[i]!.locals?.get(id);
      if (!c) {
        missing = true;
        break;
      }
      if (c.value.key !== slot.value.key) differs = true;
    }
    if (missing) {
      out.locals.delete(id);
      continue;
    }
    if (differs) {
      const candidates = states.map((s) => s.locals!.get(id)!);
      const info: Info = {
        type: slot.type,
        key: identities.join(
          id,
          candidates.map((c) => c.value.key),
        ),
      };
      let allTrue = true;
      let allFalse = true;
      for (let i = 0; i < candidates.length; i++) {
        const f = states[i]!.facts?.get(candidates[i]!.value.key);
        if (f !== true) allTrue = false;
        if (f !== false) allFalse = false;
      }
      if (allTrue) setFact(out, info.key, true);
      if (allFalse) setFact(out, info.key, false);
      out.locals.set(id, { type: slot.type, value: info });
    }
  }
  return out;
}
const EFFECT_OPS = new Set<string>([
  'write',
  'writeIntent',
  'send',
  'notify',
  'now',
  'random',
  'wait',
  'receive',
  'elapse',
  'waitUntil',
  'stop',
  'redirect',
  'debugTrap',
  ...stores,
]);
const CREATION_READ_OPS = new Set<string>(['readSample', 'memoryLength', 'copyBytes', ...loads]);
const CREATION_REF_OPS = new Set<string>(['resistor', 'combineIntents', 'refEqual']);
const SYNC_SUSPEND_OPS = new Set<string>(['wait', 'receive', 'elapse', 'waitUntil', 'stop']);
const PROCESS_JIT_OPS = new Set<string>(['elapse', 'waitUntil', 'stop']);
const JIT_PROCESS_OPS = new Set<string>(['wait', 'receive']);

function walkStack(
  region: RegionIR,
  visit: (op: OperationIR, p: InputPath) => void,
  stack: (string | number)[],
): void {
  const ops = region.operations;
  stack.push('operations');
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    stack.push(i);
    visit(op, stack);
    switch (op.kind) {
      case 'if':
        stack.push('yes');
        walkStack(op.yes, visit, stack);
        stack.pop();
        if (op.no) {
          stack.push('no');
          walkStack(op.no, visit, stack);
          stack.pop();
        }
        break;
      case 'match': {
        stack.push('arms');
        const arms = op.arms;
        for (let j = 0; j < arms.length; j++) {
          stack.push(j, 'body');
          walkStack(arms[j]!.body, visit, stack);
          stack.pop();
          stack.pop();
        }
        stack.pop();
        if (op.otherwise) {
          stack.push('otherwise');
          walkStack(op.otherwise, visit, stack);
          stack.pop();
        }
        break;
      }
      case 'while':
        stack.push('body');
        walkStack(op.body, visit, stack);
        stack.pop();
        stack.push('test', 'body');
        walkStack(op.test.body, visit, stack);
        stack.pop();
        stack.pop();
        break;
      case 'loop':
        stack.push('body');
        walkStack(op.body, visit, stack);
        stack.pop();
        break;
      case 'and':
      case 'or':
        stack.push('right', 'body');
        walkStack(op.right.body, visit, stack);
        stack.pop();
        stack.pop();
        break;
      case 'select':
        stack.push('yes', 'body');
        walkStack(op.yes.body, visit, stack);
        stack.pop();
        stack.pop();
        stack.push('no', 'body');
        walkStack(op.no.body, visit, stack);
        stack.pop();
        stack.pop();
        break;
      case 'assert':
        if (op.message) {
          stack.push('message', 'body');
          walkStack(op.message.body, visit, stack);
          stack.pop();
          stack.pop();
        }
        break;
    }
    stack.pop();
  }
  stack.pop();
}
function walk(
  region: RegionIR,
  visit: (op: OperationIR, p: InputPath) => void,
  path: InputPath = [],
): void {
  walkStack(region, visit, path.length === 0 ? [] : path.slice());
}
class DeclarationIndex {
  readonly declarations: Map<string, DeclarationIR>;
  readonly paths: Map<string, InputPath>;
  readonly enums: Map<string, readonly string[]>;
  readonly records: Map<string, RecordDeclaration['fields']>;
  readonly functions: Map<string, FunctionDeclaration>;

  constructor(base?: DeclarationIndex) {
    this.declarations = new Map(base?.declarations);
    this.paths = new Map(base?.paths);
    this.enums = new Map(base?.enums ?? Object.entries(builtins));
    this.records = new Map(base?.records);
    this.functions = new Map(base?.functions);
  }
}
// Only canonical, successfully validated device snapshots can share their declaration index.
const deviceIndexes = new WeakMap<DeviceIR, DeclarationIndex>();

export function indexedDeclarations(
  device: DeviceIR,
): ReadonlyMap<string, DeclarationIR> | undefined {
  return deviceIndexes.get(device)?.declarations;
}

class Validator {
  readonly index: DeclarationIndex;
  readonly identities = new Identities();
  readonly effectChecked = new Set<string>();
  readonly receiveOwners = new Map<string, string>();
  constructor(
    readonly device?: DeviceIR,
    previous?: DeclarationIndex,
  ) {
    const cached = previous ?? (device && deviceIndexes.get(device));
    this.index = cached ?? new DeclarationIndex();
    if (!device || cached) return;
    const { declarations, paths, enums, records, functions } = this.index;
    this.name(device.name, ['name']);
    let starts = 0;
    device.declarations.forEach((d, i) => {
      const p = ['declarations', i];
      if (d.kind === 'start') {
        if (++starts > 1) this.error('IR_REFERENCE', 'Only one start process is allowed.', p);
        return;
      }
      if (d.kind === 'assert') return;
      this.name(d.name, [...p, 'name']);
      if (declarations.has(d.name))
        this.error('IR_REFERENCE', `Duplicate declaration ${d.name}.`, p);
      declarations.set(d.name, d);
      paths.set(d.name, p);
      if (d.kind === 'enum') {
        this.uniqueNames(d.members, [...p, 'members']);
        if (!d.members.length) this.error('IR_TYPE', 'An enum must have at least one member.', p);
        enums.set(d.name, d.members);
      }
      if (d.kind === 'record') {
        this.uniqueNames(
          d.fields.map((f) => f.name),
          [...p, 'fields'],
        );
        records.set(d.name, d.fields);
      }
      if (d.kind === 'function') functions.set(d.name, d);
    });
  }
  get declarations(): ReadonlyMap<string, DeclarationIR> {
    return this.index.declarations;
  }
  get paths(): ReadonlyMap<string, InputPath> {
    return this.index.paths;
  }
  get enums(): ReadonlyMap<string, readonly string[]> {
    return this.index.enums;
  }
  get records(): ReadonlyMap<string, RecordDeclaration['fields']> {
    return this.index.records;
  }
  get functions(): ReadonlyMap<string, FunctionDeclaration> {
    return this.index.functions;
  }
  error(code: Parameters<typeof fail>[0], message: string, path: InputPath, node?: object): never {
    return fail(code, message, path.slice(), 'finalize', (node as Located | undefined)?.source);
  }
  name(name: string, p: InputPath): void {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || reserved.has(name))
      this.error('IR_REFERENCE', `Invalid or reserved identifier ${name}.`, p);
  }
  uniqueNames(names: readonly string[], p: InputPath, members = false): void {
    const seen = new Set<string>();
    names.forEach((name, i) => {
      if (members) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
          this.error('IR_REFERENCE', 'Invalid member name.', [...p, i]);
      } else this.name(name, [...p, i]);
      if (seen.has(name)) this.error('IR_REFERENCE', `Duplicate name ${name}.`, [...p, i]);
      seen.add(name);
    });
  }
  type(t: VType, p: InputPath): void {
    const v = inner(t);
    if (v.kind === 'enum' && !this.enums.has(v.name) && this.device)
      this.error('IR_REFERENCE', `Unknown enum ${v.name}.`, p);
    if (v.kind === 'record' && !this.records.has(v.name) && this.device)
      this.error('IR_REFERENCE', `Unknown record ${v.name}.`, p);
  }
  expect(actual: unknown, expected: unknown, p: InputPath, node?: object): void {
    if (!sameType(actual, expected))
      this.error(
        'IR_TYPE',
        `Expected ${this.describe(expected)}, received ${this.describe(actual)}.`,
        p,
        node,
      );
  }
  describe(t: unknown): string {
    const type = t as Record<string, unknown> | null | undefined;
    return !type
      ? 'no value'
      : type.kind === 'optional'
        ? `${this.describe(type.inner)}?`
        : String(type.name ?? type.kind);
  }
  declaration<K extends DeclarationIR['kind']>(
    name: string,
    kind: K,
    p: InputPath,
  ): Extract<DeclarationIR, { kind: K }> | undefined {
    if (!this.device) return undefined;
    const d = this.declarations.get(name);
    if (!d || d.kind !== kind)
      this.error('IR_REFERENCE', `Expected ${kind} declaration ${name}.`, p);
    return d as Extract<DeclarationIR, { kind: K }>;
  }
  ref(ref: PinRefIR | MemoryRefIR, category: string | undefined, c: Context, p: InputPath): string {
    const kind = ref.kind === 'parameter' ? ref.resource : ref.kind;
    if (category && kind !== category)
      this.error('IR_REFERENCE', 'Resource category does not match.', p);
    if (ref.kind === 'parameter') {
      const param = c.params[ref.index];
      if (!param) this.error('IR_SCOPE', 'Resource parameter is outside the current function.', p);
      if (param.type.kind !== kind)
        this.error('IR_REFERENCE', 'Resource parameter category does not match.', p);
    } else this.declaration(ref.name, kind, p);
    return kind;
  }
  field(t: VType, field: string, p: InputPath): VType {
    if (t.kind === 'sample') {
      const fields: Record<string, VType> = {
        voltage: { kind: 'optional', inner: numberType as { kind: 'number' } },
        level: { kind: 'enum', name: 'Logic' },
        status: { kind: 'enum', name: 'SampleStatus' },
      };
      if (!fields[field]) this.error('IR_REFERENCE', `Unknown sample field ${field}.`, p);
      return fields[field]!;
    }
    if (t.kind !== 'record') this.error('IR_TYPE', 'Field access requires a record or sample.', p);
    const fields = this.records.get(t.name);
    if (!fields && !this.device) return numberType;
    const f = fields?.find((f) => f.name === field);
    if (!f) this.error('IR_REFERENCE', `Unknown record field ${field}.`, p);
    return { kind: f.type };
  }
  constant(k: ConstantIR | MatchPatternIR, t: VType, p: InputPath): void {
    if (k.kind === 'none') {
      if (t.kind !== 'optional') this.error('IR_TYPE', 'none requires an optional result type.', p);
      return;
    }
    if (t.kind === 'optional')
      this.error(
        'IR_TYPE',
        'Non-null constants require a nonoptional type and explicit optional lift.',
        p,
      );
    if (
      k.kind !== t.kind ||
      ((k.kind === 'enum' || k.kind === 'record') && k.name !== ('name' in t ? t.name : undefined))
    )
      this.error('IR_TYPE', 'Constant and result types do not match.', p);
    if (k.kind === 'enum') {
      const members = this.enums.get(k.name);
      if (members && !members.includes(k.member))
        this.error('IR_REFERENCE', `Unknown enum member ${k.member}.`, p);
    }
    if (k.kind === 'record')
      this.recordFields(k.fields, t, p, (f) => ({
        kind: typeof f.value === 'boolean' ? 'bool' : 'number',
      }));
  }
  recordFields<T extends { readonly name: string }>(
    fields: readonly T[],
    t: VType,
    p: InputPath,
    get: (f: T) => VType,
  ): void {
    if (t.kind !== 'record')
      this.error('IR_TYPE', 'Record construction requires a named record type.', p);
    const expected = this.records.get(t.name);
    const seen = new Set<string>();
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      if (seen.has(f.name))
        this.error('IR_REFERENCE', 'Duplicate record field.', [...p, 'fields', i]);
      seen.add(f.name);
      if (expected) {
        const declaration = expected.find((e) => e.name === f.name);
        if (!declaration)
          this.error('IR_REFERENCE', `Unknown record field ${f.name}.`, [...p, 'fields', i]);
        this.expect(get(f), { kind: declaration.type }, [...p, 'fields', i]);
      } else get(f);
    }
    if (expected && expected.length !== fields.length)
      this.error('IR_TYPE', 'Record fields are incomplete.', p);
  }
  context(mode: Mode, returns?: VType): Context {
    return {
      mode,
      params: [],
      ...(returns ? { returns } : {}),
      loop: 0,
      results: new Map(),
      visibleResults: [],
      resultIds: new Set(),
      localIds: new Set(),
      tail: true,
      finalInstruction: true,
      computation: false,
      effectIssue: false,
    };
  }
  body(body: RegionIR, c: Context, p: InputPath): void {
    const stack = p.slice();
    const out = this.region(body, c, { facts: undefined, locals: undefined }, stack);
    if (c.returns && out.normal)
      this.error(
        'IR_CONTROL_FLOW',
        'A value-returning body has a normal path without returnValue.',
        stack,
        body,
      );
    if (c.effectIssue) {
      this.effects(body, c.mode, stack);
      return;
    }
    if (c.callees && c.mode !== 'jit') {
      const pure = c.mode === 'creation' || c.mode === 'initial' || c.mode === 'pure';
      for (const name of c.callees) {
        const fn = this.functions.get(name);
        if (!fn) continue;
        if (pure && !fn.pure) {
          this.effects(body, c.mode, stack);
          return;
        }
        const key = `${c.mode}:${name}`;
        if (!this.effectChecked.has(key)) {
          this.effectChecked.add(key);
          this.effects(fn.body, c.mode, [...(this.paths.get(name) ?? []), 'body']);
        }
      }
    }
  }
  computation(value: ComputationIR, expected: VType, mode: Mode, p: InputPath): void {
    this.type(value.type, [...p, 'type']);
    this.expect(value.type, expected, [...p, 'type']);
    const c = this.context(mode, expected);
    c.computation = true;
    this.body(value.body, c, [...p, 'body']);
  }
  conditioned(s: State, info: Info, truth: boolean): State {
    const facts = truth ? info.yes : info.no;
    if (!facts || facts.size === 0) return copy(s);
    const out = copy(s);
    for (const [key, value] of facts) setFact(out, key, value);
    return out;
  }
  region(body: RegionIR, c: Context, initial: State, p: InputPath): Flow {
    let state: State | undefined = copy(initial);
    const flow: Flow = { breaks: [], continues: [], yielded: [], yieldStates: [] };
    // Result IDs cannot shadow each other. Keep inherited definitions in place and
    // roll back only this region's additions when returning to its parent.
    const { results, visibleResults } = c;
    const resultStart = visibleResults.length;
    const q = p as (string | number)[];
    const ops = body.operations;
    const opCount = ops.length;
    const mode = c.mode;
    const pureMode = mode === 'creation' || mode === 'initial' || mode === 'pure';
    const creationMode = mode === 'creation' || mode === 'initial';
    const isReactionOrProcess = mode === 'reaction' || mode === 'process';
    const isSyncMode = mode === 'sync' || mode === 'reaction' || mode === 'pure';
    let i = 0;
    let op!: OperationIR;
    let s!: State;
    const get = (id: number, expected?: VType): Info => {
      const info = results.get(id);
      if (!info)
        this.error(
          'IR_SCOPE',
          `Result ${id} is not visible or is used before its definition.`,
          q,
          op,
        );
      if (expected) this.expect(info.type, expected, q, op);
      return info;
    };
    const result = (t: VType, details?: Partial<Info>): Info => {
      const output = op as OperationIR & ResultIR;
      if (!sameType(output.type, t)) {
        this.expect(output.type, t, [...q, 'type'], op);
      }
      const value: Info = details
        ? { type: output.type, key: `v:${output.result}`, ...details }
        : { type: output.type, key: `v:${output.result}` };
      results.set(output.result, value);
      visibleResults.push(output.result);
      return value;
    };
    const slot = (id: number): Slot => {
      const v = s.locals?.get(id);
      if (!v)
        this.error('IR_SCOPE', 'Local is not visible or not initialized.', [...q, 'local'], op);
      return v;
    };
    const child = (
      region: RegionIR,
      branch: State,
      key: string,
      overrides?: Partial<Context>,
    ): Flow => {
      q.push(key);
      const nextCtx = overrides
        ? { ...c, tail: c.tail && i === opCount - 1, ...overrides }
        : c.tail && i !== opCount - 1
          ? { ...c, tail: false }
          : c;
      const out = lexical(this.region(region, nextCtx, branch, q), branch.locals);
      if (nextCtx !== c) {
        if (nextCtx.effectIssue) c.effectIssue = true;
        if (nextCtx.callees) {
          c.callees ??= new Set();
          for (const callee of nextCtx.callees) c.callees.add(callee);
        }
      }
      q.pop();
      return out;
    };
    const accumulate = (f: Flow): void => {
      if (f.breaks.length) flow.breaks.push(...f.breaks);
      if (f.continues.length) flow.continues.push(...f.continues);
      if (f.yielded.length) flow.yielded.push(...f.yielded);
      if (f.yieldStates.length) flow.yieldStates.push(...f.yieldStates);
    };
    const valueRegion = (
      value: ValueRegionIR,
      expected: VType,
      branch: State,
      key: string,
    ): { flow: Flow; value?: Info } => {
      q.push(key, 'type');
      this.type(value.type, q);
      this.expect(value.type, expected, q);
      q.pop();
      q.push('body');
      const nextCtx: Context = { ...c, valueRegion: expected, loop: 0, tail: false };
      const f = lexical(this.region(value.body, nextCtx, branch, q), branch.locals);
      if (nextCtx.effectIssue) c.effectIssue = true;
      if (nextCtx.callees) {
        c.callees ??= new Set();
        for (const callee of nextCtx.callees) c.callees.add(callee);
      }
      q.pop();
      if (f.normal) {
        this.error('IR_CONTROL_FLOW', 'A value region has a normal path without yield.', q, value);
      }
      q.pop();
      return {
        flow: f,
        ...(f.yielded.length
          ? {
              value: {
                type: expected,
                key: `region:${'result' in op ? op.result : undefined}:${key}`,
                yes: intersect(f.yielded.map((v) => v.yes)),
                no: intersect(f.yielded.map((v) => v.no)),
              },
            }
          : {}),
      };
    };
    q.push('operations');
    for (i = 0; i < opCount; i++) {
      op = ops[i]!;
      q.push(i);
      if (!state)
        this.error('IR_CONTROL_FLOW', 'Operation follows an unconditional path terminator.', q, op);
      s = state;
      const opKind = op.kind;
      if (!c.effectIssue) {
        if (
          (pureMode && EFFECT_OPS.has(opKind)) ||
          (creationMode &&
            ((opKind === 'read' && op.resource !== 'property' && op.resource !== 'const') ||
              CREATION_READ_OPS.has(opKind))) ||
          (mode === 'creation' &&
            (CREATION_REF_OPS.has(opKind) ||
              ((opKind === 'call' || opKind === 'callValue') &&
                op.args.some((a) => a.kind !== 'value')))) ||
          (isReactionOrProcess && (opKind === 'redirect' || opKind === 'debugTrap')) ||
          (isSyncMode && SYNC_SUSPEND_OPS.has(opKind)) ||
          (mode === 'process' && PROCESS_JIT_OPS.has(opKind)) ||
          (mode === 'jit' && JIT_PROCESS_OPS.has(opKind))
        ) {
          c.effectIssue = true;
        }
      }
      if (opKind === 'call' || opKind === 'callValue' || opKind === 'waitUntil') {
        c.callees ??= new Set();
        c.callees.add(opKind === 'waitUntil' ? op.predicate : op.name);
      }
      if ('result' in op) {
        const vt = inner(op.type);
        if (vt.kind === 'enum' || vt.kind === 'record') this.type(op.type, [...q, 'type']);
        if (c.resultIds.has(op.result))
          this.error('IR_SCOPE', `Duplicate result ${op.result}.`, [...q, 'result'], op);
        c.resultIds.add(op.result);
      }
      switch (op.kind) {
        case 'constant': {
          this.constant(op.constant, op.type, [...q, 'constant']);
          const info = result(op.type, op.constant.kind === 'none' ? { none: true } : undefined);
          if (op.constant.kind === 'none') setFact(s, info.key, false);
          break;
        }
        case 'read': {
          const d = this.declaration(op.name, op.resource, q);
          result(d?.type ?? op.type);
          break;
        }
        case 'parameter': {
          const param = c.params[op.index];
          if (!param)
            this.error('IR_SCOPE', 'Parameter index is outside the current function.', q, op);
          if (param.type.kind === 'pin' || param.type.kind === 'memory')
            this.error('IR_TYPE', 'Resource parameters cannot be read as values.', q, op);
          result(param.type as VType, { key: `parameter:${op.index}` });
          break;
        }
        case 'reactionValue':
          if (!c.reaction)
            this.error(
              'IR_SCOPE',
              'Reaction bindings are only visible inside their response body.',
              q,
              op,
            );
          result(c.reaction.sourceType, { key: `reaction:${op.binding}` });
          break;
        case 'reactionCapture':
          if (!c.reaction)
            this.error(
              'IR_SCOPE',
              'Reaction captures are only visible inside their response body.',
              q,
              op,
            );
          if (!c.reaction.captures[op.index])
            this.error('IR_SCOPE', 'Reaction capture index is out of range.', q, op);
          result(c.reaction.captures[op.index]!.value.type, { key: `capture:${op.index}` });
          break;
        case 'unary': {
          const info = get(op.value, op.operator === 'not' ? boolType : numberType);
          result(
            op.operator === 'not' ? boolType : numberType,
            op.operator === 'not' && (info.no || info.yes)
              ? { yes: info.no, no: info.yes }
              : undefined,
          );
          break;
        }
        case 'binary': {
          const left = get(op.left),
            right = get(op.right);
          if (op.operator === 'equal' || op.operator === 'notEqual') {
            this.expect(left.type, right.type, q, op);
            if (
              !comparable(left.type) &&
              !(left.type.kind === 'optional' && (left.none || right.none))
            )
              this.error('IR_TYPE', 'Intent values do not support content equality.', q, op);
            const tested = left.none ? right : right.none ? left : undefined;
            const equal = op.operator === 'equal';
            result(
              boolType,
              tested
                ? { yes: new Map([[tested.key, !equal]]), no: new Map([[tested.key, equal]]) }
                : undefined,
            );
          } else if (op.operator === 'concat') {
            get(op.left, stringType);
            get(op.right, stringType);
            result(stringType);
          } else {
            get(op.left, numberType);
            get(op.right, numberType);
            result(
              op.operator === 'lessThan' ||
                op.operator === 'lessThanOrEqual' ||
                op.operator === 'greaterThan' ||
                op.operator === 'greaterThanOrEqual'
                ? boolType
                : numberType,
            );
          }
          break;
        }
        case 'numeric':
          if (op.args.length !== (['min', 'max', 'pow'].includes(op.builtin) ? 2 : 1))
            this.error('IR_TYPE', 'Numeric builtin argument count does not match.', q, op);
          op.args.forEach((arg: number) => get(arg, numberType));
          result(op.builtin.startsWith('is') ? boolType : numberType);
          break;
        case 'record':
          this.recordFields(op.fields, op.type, q, (f) => get(f.value).type);
          result(op.type);
          break;
        case 'field': {
          const value = get(op.value),
            t = value.type;
          const fieldType =
            t.kind === 'record' && !this.device ? op.type : this.field(t, op.field, q);
          result(fieldType, { key: this.identities.field(value.key, op.field) });
          break;
        }
        case 'bytes':
          op.elements.forEach((id: number) => get(id, numberType));
          result(bytesType);
          break;
        case 'length': {
          const t = get(op.value).type;
          if (!['string', 'bytes'].includes(t.kind))
            this.error('IR_TYPE', 'length requires string or bytes.', q, op);
          result(numberType);
          break;
        }
        case 'index': {
          const t = get(op.value).type;
          if (!['string', 'bytes'].includes(t.kind))
            this.error('IR_TYPE', 'index requires string or bytes.', q, op);
          get(op.index, numberType);
          result(t.kind === 'string' ? stringType : numberType);
          break;
        }
        case 'optional': {
          const t = get(op.value).type;
          if (t.kind === 'optional')
            this.error('IR_TYPE', 'Optional types cannot be nested.', q, op);
          const v = result({ kind: 'optional', inner: t });
          setFact(s, v.key, true);
          break;
        }
        case 'isNone': {
          const v = get(op.value);
          if (v.type.kind !== 'optional')
            this.error('IR_TYPE', 'isNone requires an optional value.', q, op);
          result(boolType, { yes: new Map([[v.key, false]]), no: new Map([[v.key, true]]) });
          break;
        }
        case 'nonNull': {
          const v = get(op.value);
          if (v.type.kind !== 'optional' || s.facts?.get(v.key) !== true)
            this.error('IR_TYPE', 'nonNull requires a dominating non-null proof.', q, op);
          result(v.type.inner);
          break;
        }
        case 'local': {
          if (c.localIds.has(op.local))
            this.error('IR_SCOPE', 'Duplicate local identifier.', q, op);
          c.localIds.add(op.local);
          this.type(op.type, [...q, 'type']);
          const info = get(op.initial, op.type);
          setLocal(s, op.local, { type: op.type, value: info });
          break;
        }
        case 'localRead': {
          const local = slot(op.local);
          result(local.type, local.value);
          break;
        }
        case 'localWrite': {
          const local = slot(op.local);
          const info = get(op.value, local.type);
          setLocal(s, op.local, { type: local.type, value: info });
          break;
        }
        case 'write': {
          const d = this.declaration(op.name, 'state', q);
          get(op.value, d?.type);
          break;
        }
        case 'memoryLength':
          this.ref(op.memory, 'memory', c, q);
          result(numberType);
          break;
        case 'load8':
        case 'load16le':
        case 'load16be':
        case 'load32le':
        case 'load32be':
        case 'loadF32le':
        case 'loadF64le':
          this.ref(op.memory, 'memory', c, q);
          get(op.offset, numberType);
          result(numberType);
          break;
        case 'store8':
        case 'store16le':
        case 'store16be':
        case 'store32le':
        case 'store32be':
        case 'storeF32le':
        case 'storeF64le':
          this.ref(op.memory, 'memory', c, q);
          get(op.offset, numberType);
          get(op.value, numberType);
          break;
        case 'copyBytes':
          this.ref(op.memory, 'memory', c, q);
          get(op.offset, numberType);
          get(op.length, numberType);
          result(bytesType);
          break;
        case 'readSample':
          this.ref(op.pin, 'pin', c, q);
          result(sampleType);
          break;
        case 'resistor':
          this.ref(op.to, 'pin', c, q);
          get(op.resistance, numberType);
          result(intentType);
          break;
        case 'combineIntents':
          op.values.forEach((id: number) => get(id, intentType));
          result(intentType);
          break;
        case 'refEqual':
          this.expect(
            { kind: this.ref(op.left, undefined, c, q) },
            { kind: this.ref(op.right, undefined, c, q) },
            q,
          );
          result(boolType);
          break;
        case 'writeIntent':
          this.ref(op.pin, 'pin', c, q);
          get(op.value, intentType);
          break;
        case 'call':
        case 'callValue': {
          const target = this.declaration(op.name, 'function', q);
          if (target && op.pure && !target.pure)
            this.error('IR_EFFECT', 'A pure call must target an explicitly pure function.', q, op);
          if (target && op.args.length !== target.params.length)
            this.error('IR_TYPE', 'Call argument count does not match.', q, op);
          op.args.forEach((arg, index) => {
            const param = target?.params[index];
            if (arg.kind === 'value') {
              if (param && (param.type.kind === 'pin' || param.type.kind === 'memory'))
                this.error('IR_TYPE', 'Resource argument required.', q, op);
              get(arg.value, param?.type as VType | undefined);
            } else {
              if (param && !(param.type.kind === 'pin' || param.type.kind === 'memory'))
                this.error('IR_TYPE', 'Value argument required.', q, op);
              this.ref(arg, param?.type.kind, c, q);
            }
          });
          if (op.kind === 'callValue') {
            if (target && !target.returns)
              this.error('IR_TYPE', 'callValue requires a value-returning function.', q, op);
            result(target?.returns ?? op.type);
          } else if (target?.returns)
            this.error(
              'IR_TYPE',
              'call cannot discard the return type of a value-returning function.',
              q,
              op,
            );
          break;
        }
        case 'send': {
          const channel = this.declaration(op.channel, 'channel', q);
          if (channel?.direction === 'input')
            this.error('IR_REFERENCE', 'send requires an output channel.', q, op);
          get(op.value, channel?.type);
          break;
        }
        case 'notify': {
          const d = this.declaration(op.notification, 'notification', q);
          if (d?.direction === 'input')
            this.error('IR_REFERENCE', 'notify requires an output notification.', q, op);
          break;
        }
        case 'receive': {
          const channel = this.declaration(op.channel, 'channel', q);
          if (channel?.direction === 'output')
            this.error('IR_REFERENCE', 'receive requires an input channel.', q, op);
          result(channel?.type ?? op.type);
          break;
        }
        case 'now':
        case 'random':
          result(numberType);
          break;
        case 'if': {
          const condition = get(op.condition, boolType);
          const yes = child(op.yes, this.conditioned(s, condition, true), 'yes');
          const no = op.no
            ? child(op.no, this.conditioned(s, condition, false), 'no')
            : {
                normal: this.conditioned(s, condition, false),
                breaks: [],
                continues: [],
                yielded: [],
                yieldStates: [],
              };
          accumulate(yes);
          accumulate(no);
          state = merge(
            [yes.normal, no.normal].filter((v): v is State => !!v),
            this.identities,
          );
          break;
        }
        case 'match': {
          const value = get(op.value),
            base = inner(value.type);
          const seen = new Set<string>();
          const branches: State[] = [];
          for (let j = 0; j < op.arms.length; j++) {
            const arm = op.arms[j]!,
              pattern = arm.pattern;
            this.constant(pattern, pattern.kind === 'none' ? value.type : base, [
              ...q,
              'arms',
              j,
              'pattern',
            ]);
            const key =
              pattern.kind === 'enum'
                ? `${pattern.name}.${pattern.member}`
                : `${pattern.kind}:${String('value' in pattern ? pattern.value : undefined)}`;
            if (seen.has(key))
              this.error('IR_CONTROL_FLOW', 'Duplicate match pattern.', [...q, 'arms', j]);
            seen.add(key);
            const branch = copy(s);
            if (value.type.kind === 'optional') setFact(branch, value.key, pattern.kind !== 'none');
            q.push('arms', j, 'body');
            const armCtx = c.tail && i !== opCount - 1 ? { ...c, tail: false } : c;
            const f = lexical(this.region(arm.body, armCtx, branch, q), branch.locals);
            if (armCtx !== c) {
              if (armCtx.effectIssue) c.effectIssue = true;
              if (armCtx.callees) {
                c.callees ??= new Set();
                for (const callee of armCtx.callees) c.callees.add(callee);
              }
            }
            q.pop();
            q.pop();
            q.pop();
            accumulate(f);
            if (f.normal) branches.push(f.normal);
          }
          // The standalone block validator only knows built-in enum members. JIT block
          // validation must keep that rule even when a device index is present; otherwise
          // validateBoundBlockIR would accept a block validateBlockIR rejects. Non-JIT
          // device computations may continue to use declared members.
          const exhaustive =
            base.kind === 'bool'
              ? seen.has('bool:true') && seen.has('bool:false')
              : base.kind === 'enum'
                ? this.enums.get(base.name)?.every((m) => seen.has(`${base.name}.${m}`)) &&
                  (c.mode !== 'jit' || Object.hasOwn(builtins, base.name))
                : false;
          const complete =
            exhaustive && (value.type.kind !== 'optional' || seen.has('none:undefined'));
          if (op.otherwise) {
            const branch = copy(s);
            if (value.type.kind === 'optional' && seen.has('none:undefined'))
              setFact(branch, value.key, true);
            const f = child(op.otherwise, branch, 'otherwise');
            accumulate(f);
            if (f.normal) branches.push(f.normal);
          } else if (!complete)
            this.error(
              'IR_CONTROL_FLOW',
              'Match requires exhaustive patterns or a default region.',
              q,
              op,
            );
          state = merge(branches, this.identities);
          break;
        }
        case 'while':
        case 'loop': {
          const written = new Set<number>();
          if (s.locals && s.locals.size > 0) {
            walk(op.body, (nested) => {
              if (nested.kind === 'localWrite' && s.locals!.has(nested.local))
                written.add(nested.local);
            });
            if (op.kind === 'while')
              walk(op.test.body, (nested) => {
                if (nested.kind === 'localWrite' && s.locals!.has(nested.local))
                  written.add(nested.local);
              });
          }
          // Loop-carried slots get independent phi identities. Body result IDs denote
          // fresh snapshots on each iteration and must never carry proofs backwards.
          const header = (backedges: State[]): State => {
            const next = copy(s),
              incoming = [s, ...backedges];
            for (const id of written) {
              const slot = s.locals!.get(id)!;
              const value: Info = { type: slot.type, key: `loop:${q.join('.')}:${id}` };
              setLocal(next, id, { type: slot.type, value });
              const facts = incoming.map((st) => {
                const v = st.locals?.get(id)?.value;
                return v ? st.facts?.get(v.key) : undefined;
              });
              if (facts.every((fact) => fact === true)) setFact(next, value.key, true);
              else if (facts.every((fact) => fact === false)) setFact(next, value.key, false);
            }
            return next;
          };
          let loopState = header([]);
          const resultIds = new Set(c.resultIds),
            localIds = new Set(c.localIds);
          let test: ReturnType<typeof valueRegion> | undefined;
          let f: Flow;
          for (;;) {
            c.resultIds.clear();
            for (const id of resultIds) c.resultIds.add(id);
            c.localIds.clear();
            for (const id of localIds) c.localIds.add(id);
            test =
              op.kind === 'while' ? valueRegion(op.test, boolType, loopState, 'test') : undefined;
            const afterTest = test
              ? (merge(test.flow.yieldStates, this.identities) ?? loopState)
              : loopState;
            const entry = test?.value ? this.conditioned(afterTest, test.value, true) : afterTest;
            f = child(op.body, entry, 'body', { loop: c.loop + 1, tail: false });
            const backedges = [f.normal, ...f.continues].filter((value): value is State => !!value);
            const next = header(backedges);
            const stable = [...written].every((id) => {
              const key = next.locals!.get(id)!.value.key;
              return next.facts?.get(key) === loopState.facts?.get(key);
            });
            if (stable) break;
            loopState = next;
          }
          flow.yielded.push(...f.yielded);
          flow.yieldStates.push(...f.yieldStates);
          const exits = [...f.breaks];
          if (op.kind === 'while' && test?.value) {
            const afterTest = merge(test.flow.yieldStates, this.identities) ?? loopState;
            exits.push(this.conditioned(afterTest, test.value, false));
          }
          state = merge(exits, this.identities);
          break;
        }
        case 'and':
        case 'or': {
          const left = get(op.left, boolType),
            isAnd = op.kind === 'and';
          const right = valueRegion(op.right, boolType, this.conditioned(s, left, isAnd), 'right');
          const rightInfo = right.value;
          const combine = (a?: Facts, b?: Facts): Facts | undefined => {
            if (!a && !b) return undefined;
            if (!a) return new Map(b);
            if (!b) return new Map(a);
            return new Map([...a, ...b]);
          };
          const yes = isAnd
            ? combine(left.yes, rightInfo?.yes)
            : intersect([left.yes, combine(left.no, rightInfo?.yes)]);
          const no = isAnd
            ? intersect([left.no, combine(left.yes, rightInfo?.no)])
            : combine(left.no, rightInfo?.no);
          result(boolType, yes || no ? { yes, no } : undefined);
          state = merge(
            [this.conditioned(s, left, !isAnd), ...right.flow.yieldStates],
            this.identities,
          );
          break;
        }
        case 'select': {
          const condition = get(op.condition, boolType);
          const yes = valueRegion(op.yes, op.type, this.conditioned(s, condition, true), 'yes');
          const no = valueRegion(op.no, op.type, this.conditioned(s, condition, false), 'no');
          result(op.type);
          state = merge([...yes.flow.yieldStates, ...no.flow.yieldStates], this.identities);
          break;
        }
        case 'assert': {
          const condition = get(op.condition, boolType);
          if (op.message)
            valueRegion(op.message, stringType, this.conditioned(s, condition, false), 'message');
          state = this.conditioned(s, condition, true);
          break;
        }
        case 'wait':
          if (c.valueRegion || c.mode !== 'process')
            this.error('IR_EFFECT', 'wait is only allowed in a process statement region.', q, op);
          get(op.duration, numberType);
          break;
        case 'elapse':
          if (c.valueRegion || c.mode !== 'jit')
            this.error('IR_EFFECT', 'elapse is only allowed in a JIT statement region.', q, op);
          get(op.duration, numberType);
          break;
        case 'waitUntil':
          if (c.mode !== 'jit')
            this.error('IR_EFFECT', 'waitUntil requires a JIT instruction.', q, op);
          if (
            c.valueRegion ||
            c.loop ||
            !c.tail ||
            i !== body.operations.length - 1 ||
            !c.finalInstruction
          )
            this.error(
              'IR_JIT_BOUNDARY',
              'waitUntil must be on the final instruction tail path.',
              q,
              op,
            );
          {
            const fn = this.declaration(op.predicate, 'function', q);
            if (fn && (!fn.pure || fn.params.length || !sameType(fn.returns, boolType)))
              this.error(
                'IR_TYPE',
                'waitUntil requires a zero-parameter pure bool function.',
                q,
                op,
              );
          }
          state = undefined;
          break;
        case 'redirect':
          if (!['jit', 'sync'].includes(c.mode))
            this.error('IR_EFFECT', 'redirect is not permitted in this context.', q, op);
          get(op.target, numberType);
          get(op.delay, numberType);
          state = undefined;
          break;
        case 'debugTrap':
          if (!['jit', 'sync'].includes(c.mode) || c.valueRegion)
            this.error('IR_EFFECT', 'debugTrap is not permitted in this context.', q, op);
          if (op.pc !== undefined) get(op.pc, numberType);
          break;
        case 'stop':
          if (c.mode !== 'jit' || c.valueRegion)
            this.error('IR_EFFECT', 'stop requires a JIT statement region.', q, op);
          state = undefined;
          break;
        case 'return':
          if (
            c.valueRegion ||
            c.returns ||
            c.mode === 'jit' ||
            c.computation ||
            c.mode === 'creation' ||
            c.mode === 'initial'
          )
            this.error('IR_CONTROL_FLOW', 'Void return is not valid in this body.', q, op);
          state = undefined;
          break;
        case 'returnValue':
          if (c.valueRegion || !c.returns)
            this.error('IR_CONTROL_FLOW', 'returnValue is not valid in this body.', q, op);
          get(op.value, c.returns);
          state = undefined;
          break;
        case 'yield':
          if (!c.valueRegion)
            this.error('IR_CONTROL_FLOW', 'yield requires a value region.', q, op);
          {
            const value = get(op.value, c.valueRegion);
            flow.yielded.push(value);
            flow.yieldStates.push(s);
          }
          state = undefined;
          break;
        case 'break':
        case 'continue':
          if (!c.loop)
            this.error(
              'IR_CONTROL_FLOW',
              `${op.kind} requires an enclosing loop in this region.`,
              q,
              op,
            );
          (op.kind === 'break' ? flow.breaks : flow.continues).push(s);
          state = undefined;
          break;
      }
      q.pop();
    }
    q.pop();
    if (state) flow.normal = state;
    while (visibleResults.length > resultStart) results.delete(visibleResults.pop()!);
    return flow;
  }
  effects(body: RegionIR, mode: Mode, path: InputPath): void {
    const pure = mode === 'creation' || mode === 'initial' || mode === 'pure';
    const creation = mode === 'creation' || mode === 'initial';
    const isReactionOrProcess = mode === 'reaction' || mode === 'process';
    const isSyncMode = mode === 'sync' || mode === 'reaction' || mode === 'pure';
    walk(
      body,
      (op, p) => {
        const kind = op.kind;
        if (pure && EFFECT_OPS.has(kind))
          this.error('IR_EFFECT', `${kind} is not allowed in ${mode} code.`, p, op);
        if (
          creation &&
          ((kind === 'read' && op.resource !== 'property' && op.resource !== 'const') ||
            CREATION_READ_OPS.has(kind))
        )
          this.error('IR_EFFECT', 'Creation computations cannot read runtime resources.', p, op);
        if (
          mode === 'creation' &&
          (CREATION_REF_OPS.has(kind) ||
            ((kind === 'call' || kind === 'callValue') && op.args.some((a) => a.kind !== 'value')))
        )
          this.error(
            'IR_EFFECT',
            'Ordinary creation computations cannot use resource references or intents.',
            p,
            op,
          );
        if (isReactionOrProcess && kind === 'redirect')
          this.error('IR_EFFECT', 'Control redirection requires a bound JIT entry.', p, op);
        if (isReactionOrProcess && kind === 'debugTrap')
          this.error('IR_EFFECT', 'debugTrap requires a JIT-capable context.', p, op);
        if (isSyncMode && SYNC_SUSPEND_OPS.has(kind))
          this.error('IR_EFFECT', 'Synchronous code cannot suspend or use JIT control.', p, op);
        if (mode === 'process' && PROCESS_JIT_OPS.has(kind))
          this.error('IR_EFFECT', 'Process code cannot use JIT control.', p, op);
        if (mode === 'jit' && JIT_PROCESS_OPS.has(kind))
          this.error('IR_EFFECT', 'JIT code cannot use process suspension.', p, op);
        if (kind === 'call' || kind === 'callValue' || kind === 'waitUntil') {
          const name = kind === 'waitUntil' ? op.predicate : op.name;
          const fn = this.functions.get(name);
          if (fn && pure && !fn.pure)
            this.error(
              'IR_EFFECT',
              'Pure contexts can only call explicitly pure functions.',
              p,
              op,
            );
          // Bound JIT calls target an already validated device. All sync/pure function
          // effects are legal in JIT code; other modes can impose additional restrictions.
          if (fn && mode !== 'jit') {
            const key = `${mode}:${name}`;
            if (!this.effectChecked.has(key)) {
              this.effectChecked.add(key);
              this.effects(fn.body, mode, [...(this.paths.get(name) ?? []), 'body']);
            }
          }
        }
      },
      path,
    );
  }
  source(path: readonly string[], p: InputPath, notification: boolean): VType | undefined {
    if (!path.length) this.error('IR_SCHEMA', 'An observation source path cannot be empty.', p);
    const declaration = this.declarations.get(path[0]!);
    if (!declaration) this.error('IR_REFERENCE', 'Observation source does not exist.', p);
    let type: VType;
    let start = 1;
    if (declaration.kind === 'notification' && notification) {
      if (declaration.direction !== 'input' || path.length !== 1)
        this.error('IR_REFERENCE', 'Only input notifications can trigger a process.', p);
      return undefined;
    }
    if (declaration.kind === 'pin') {
      if (path[1] !== 'sample')
        this.error('IR_REFERENCE', 'Pin observation must select sample.', p);
      type = sampleType;
      start = 2;
    } else if (declaration.kind === 'state' || declaration.kind === 'derived')
      type = declaration.type;
    else
      this.error(
        'IR_REFERENCE',
        'An observation source must be state, derived, pin.sample or an input notification.',
        p,
      );
    for (let i = start; i < path.length; i++) type = this.field(type, path[i]!, [...p, i]);
    if (!comparable(type)) this.error('IR_TYPE', 'Observation sources must be comparable.', p);
    return type;
  }
  cycle(graph: Map<string, Set<string>>, label: string): void {
    const active = new Set<string>(),
      done = new Set<string>();
    const visit = (name: string): void => {
      if (active.has(name))
        this.error(
          'IR_DEPENDENCY',
          `${label} dependency cycle includes ${name}.`,
          this.paths.get(name) ?? [],
        );
      if (done.has(name)) return;
      active.add(name);
      for (const next of graph.get(name) ?? []) if (graph.has(next)) visit(next);
      active.delete(name);
      done.add(name);
    };
    for (const key of graph.keys()) visit(key);
  }
  dependencies(
    body: RegionIR,
    resources: readonly string[],
    seen = new Set<string>(),
  ): Set<string> {
    const deps = new Set<string>();
    walk(body, (op) => {
      if (op.kind === 'read' && resources.includes(op.resource)) deps.add(op.name);
      if ((op.kind === 'call' || op.kind === 'callValue') && !seen.has(op.name)) {
        seen.add(op.name);
        const fn = this.functions.get(op.name);
        if (fn) for (const name of this.dependencies(fn.body, resources, seen)) deps.add(name);
      }
    });
    return deps;
  }
  validateCallGraph(functions: Iterable<FunctionDeclaration>): void {
    const graph = new Map<string, Set<string>>();
    const collect = (region: RegionIR, targets: Set<string>): void => {
      const ops = region.operations;
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        switch (op.kind) {
          case 'call':
          case 'callValue':
            targets.add(op.name);
            break;
          case 'if':
            collect(op.yes, targets);
            if (op.no) collect(op.no, targets);
            break;
          case 'match':
            for (let j = 0; j < op.arms.length; j++) collect(op.arms[j]!.body, targets);
            if (op.otherwise) collect(op.otherwise, targets);
            break;
          case 'while':
            collect(op.body, targets);
            collect(op.test.body, targets);
            break;
          case 'loop':
            collect(op.body, targets);
            break;
          case 'and':
          case 'or':
            collect(op.right.body, targets);
            break;
          case 'select':
            collect(op.yes.body, targets);
            collect(op.no.body, targets);
            break;
          case 'assert':
            if (op.message) collect(op.message.body, targets);
            break;
        }
      }
    };
    for (const fn of functions) {
      const targets = new Set<string>();
      collect(fn.body, targets);
      graph.set(fn.name, targets);
    }
    this.cycle(graph, 'Synchronous call');
  }
  validateFunction(d: FunctionDeclaration, p: InputPath): void {
    this.uniqueNames(
      d.params.map((param) => param.name),
      [...p, 'params'],
    );
    d.params.forEach((param, j) => {
      if (this.declarations.has(param.name))
        this.error('IR_REFERENCE', 'A parameter cannot shadow a device member.', [
          ...p,
          'params',
          j,
        ]);
      if (!(param.type.kind === 'pin' || param.type.kind === 'memory'))
        this.type(param.type as VType, [...p, 'params', j, 'type']);
    });
    if (d.returns) this.type(d.returns, [...p, 'returns']);
    const mode = d.pure ? 'pure' : 'sync';
    this.effectChecked.add(`${mode}:${d.name}`);
    const c = this.context(mode, d.returns);
    c.params = d.params;
    this.body(d.body, c, [...p, 'body']);
  }
  validateDevice(): void {
    this.validateCallGraph(this.functions.values());
    const creationGraph = new Map<string, Set<string>>(),
      derivedGraph = new Map<string, Set<string>>();
    this.device!.declarations.forEach((d, i) => {
      const p: InputPath = ['declarations', i];
      if ('type' in d && d.type) this.type(d.type, [...p, 'type']);
      if (d.kind === 'property' || d.kind === 'const' || d.kind === 'state') {
        const base = inner(d.type);
        if (
          ['sample', 'intent'].includes(base.kind) ||
          (d.kind === 'property' && base.kind === 'record')
        )
          this.error(
            'IR_TYPE',
            'Type is not valid at this declaration position.',
            [...p, 'type'],
            d,
          );
        const key = d.kind === 'property' ? 'default' : d.kind === 'const' ? 'value' : 'initial';
        const initialization =
          d.kind === 'property' ? d.default : d.kind === 'const' ? d.value : d.initial;
        if (initialization) {
          this.computation(initialization, d.type, 'creation', [...p, key]);
          creationGraph.set(d.name, this.dependencies(initialization.body, ['property', 'const']));
        }
      } else if (d.kind === 'derived') {
        this.computation(d.value, d.type, 'pure', [...p, 'value']);
        derivedGraph.set(d.name, this.dependencies(d.value.body, ['derived']));
      } else if (d.kind === 'pin') {
        for (const key of ['low', 'high'] as const)
          if (d[key]) this.computation(d[key], numberType, 'creation', [...p, key]);
        if (d.initial) this.computation(d.initial, intentType, 'initial', [...p, 'initial']);
      } else if (d.kind === 'memory')
        this.computation(d.length, numberType, 'creation', [...p, 'length']);
      else if (d.kind === 'channel') {
        if (!['number', 'bool', 'record', 'bytes'].includes(d.type.kind))
          this.error('IR_TYPE', 'Invalid channel payload type.', [...p, 'type'], d);
        if ((d.type.kind === 'bytes') !== !!d.maxLength)
          this.error('IR_TYPE', 'Only bytes channels require maxLength.', p, d);
        this.computation(d.capacity, numberType, 'creation', [...p, 'capacity']);
        if (d.maxLength) this.computation(d.maxLength, numberType, 'creation', [...p, 'maxLength']);
        if (d.overflow)
          this.computation(d.overflow, { kind: 'enum', name: 'Overflow' }, 'creation', [
            ...p,
            'overflow',
          ]);
      } else if (d.kind === 'function') {
        this.validateFunction(d, p);
      } else if (d.kind === 'start' || d.kind === 'on') {
        if (d.kind === 'on') this.source(d.sourcePath, [...p, 'sourcePath'], true);
        this.body(d.body, this.context('process'), [...p, 'body']);
        walk(d.body, (op) => {
          if (op.kind === 'receive') {
            const owner = `${i}`;
            const old = this.receiveOwners.get(op.channel);
            if (old && old !== owner) {
              const error = new BuildError([
                {
                  code: 'IR_REFERENCE',
                  message: 'An input channel cannot have multiple consumer processes.',
                  phase: 'finalize',
                  path: p,
                  related: [],
                },
              ]);
              Object.defineProperty(error, 'code', { value: 'CHANNEL_CONSUMER_CONFLICT' });
              throw error;
            }
            this.receiveOwners.set(op.channel, owner);
          }
        });
      } else if (d.kind === 'reaction') {
        const source = this.source(d.sourcePath, [...p, 'sourcePath'], false);
        this.expect(d.sourceType, source, [...p, 'sourceType']);
        this.type(d.sourceType, [...p, 'sourceType']);
        const names = [d.previous, d.current, ...d.captures.map((capture) => capture.name)];
        d.captures.forEach((capture, j) => {
          if (!comparable(capture.value.type))
            this.error('IR_TYPE', 'Capture results must be comparable.', [...p, 'captures', j]);
          this.computation(capture.value, capture.value.type, 'pure', [
            ...p,
            'captures',
            j,
            'value',
          ]);
        });
        const c = this.context('reaction');
        c.reaction = d;
        this.body(d.body, c, [...p, 'body']);
        this.uniqueNames(names, p);
        for (const name of names)
          if (this.declarations.has(name))
            this.error('IR_REFERENCE', 'Reaction bindings cannot shadow device members.', p);
      } else if (d.kind === 'assert') this.body(d.body, this.context('creation'), [...p, 'body']);
    });
    this.cycle(creationGraph, 'Creation');
    this.cycle(derivedGraph, 'Derived');
  }
  validateBlock(block: BlockIR): void {
    block.instructions.forEach((instruction, i) => {
      const c = this.context('jit');
      c.finalInstruction = i === block.instructions.length - 1;
      this.body(instruction.body, c, ['instructions', i, 'body']);
    });
  }
}
function locateError(error: unknown, input: unknown): never {
  if (!(error instanceof BuildError)) throw error;
  const diagnostics = error.diagnostics.map((diagnostic) => {
    if (diagnostic.source) return diagnostic;
    let node: unknown = input,
      source;
    const consider = (): void => {
      const candidate = (node as Located | null | undefined)?.source;
      if (
        candidate &&
        typeof candidate === 'object' &&
        ((typeof candidate.label === 'string' &&
          candidate.uri === undefined &&
          candidate.range === undefined) ||
          (typeof candidate.uri === 'string' &&
            candidate.range?.start?.line >= 1 &&
            candidate.range?.start?.column >= 1 &&
            candidate.range?.end?.line >= 1 &&
            candidate.range?.end?.column >= 1))
      )
        source = candidate;
    };
    consider();
    for (const part of diagnostic.path) {
      node = (node as Record<string | number, unknown> | null | undefined)?.[part];
      consider();
    }
    return source ? { ...diagnostic, source } : diagnostic;
  });
  const located = new BuildError(diagnostics as [Diagnostic, ...Diagnostic[]]);
  const runtimeCode = Object.getOwnPropertyDescriptor(error, 'code');
  if (runtimeCode?.value === 'CHANNEL_CONSUMER_CONFLICT')
    Object.defineProperty(located, 'code', runtimeCode);
  throw located;
}
/**
 * 校验结果按输入对象身份缓存：同一份 IR 被多个器件库、多块板或多次装载复用时只做一次
 * 深拷贝与校验。键是调用方传入的对象，也登记校验后的冻结副本，因此把已校验结果再传回来
 * 同样命中。只缓存成功结果，非法 IR 每次都重跑校验并抛出相同诊断。
 * 边界：输入对象在首次校验成功后必须视为不可变（IR 类型全为 readonly，生成方每次构建
 * 新对象）；就地改写同一对象后再校验不会反映到缓存结果。
 */
const validatedDevices = new WeakMap<object, DeviceIR>();
const validatedBlocks = new WeakMap<object, BlockIR>();
const boundBlocks = new WeakMap<BlockIR, WeakSet<DeviceIR>>();
/** Internal: resolve a validated input to the frozen canonical snapshot used as cache identity. */
export function canonicalDeviceIR(device: DeviceIR): DeviceIR {
  return validatedDevices.get(device) ?? device;
}
/**
 * 绑定块的结构回退缓存。对象身份仍是首选键；身份未命中时先用 O(1) 形状键筛选，
 * 只有同一形状已经出现过才计算完整结构摘要，再以完整结构相等确认。每个器件最多
 * 保留 64 个形状桶、64 个规范块（单桶 8 个），以及 32 个摘要桶、64 个已绑定块；
 * 均按插入顺序淘汰最旧项。形状桶只保存已校验的规范块，不保留调用方原始输入。
 */
const BLOCK_SHAPE_BUCKETS = 64;
const BLOCK_SHAPE_BLOCKS = 64;
const BLOCK_SHAPE_PER_BUCKET = 8;
const BLOCK_DIGEST_BUCKETS = 32;
const BLOCK_DIGEST_BLOCKS = 64;
interface BlockShapeCache {
  readonly buckets: Map<string, BlockIR[]>;
  count: number;
}
const boundBlockShapes = new WeakMap<DeviceIR, BlockShapeCache>();
const boundBlockDigests = new WeakMap<DeviceIR, Map<string, BlockIR[]>>();

function remembered<T>(cache: WeakMap<object, T>, input: unknown): T | undefined {
  return typeof input === 'object' && input !== null ? cache.get(input) : undefined;
}
function remember<T extends object>(cache: WeakMap<object, T>, input: unknown, result: T): void {
  if (typeof input === 'object' && input !== null) cache.set(input, result);
  cache.set(result, result);
}
/** O(1) 形状键：指令数、首末 pc/nextPc 与首条指令的操作数；异常输入返回 undefined。 */
function cheapShapeKey(input: unknown): string | undefined {
  try {
    if (input === null || typeof input !== 'object') return undefined;
    const block = input as { readonly kind?: unknown; readonly instructions?: unknown };
    if (block.kind !== 'block' || !Array.isArray(block.instructions)) return undefined;
    const count = block.instructions.length;
    if (count === 0) return undefined;
    const first = block.instructions[0] as
      { readonly pc?: unknown; readonly body?: unknown } | undefined;
    const last = block.instructions[count - 1] as
      { readonly pc?: unknown; readonly nextPc?: unknown } | undefined;
    if (!first || !last || typeof first !== 'object' || typeof last !== 'object') return undefined;
    const body = first.body;
    if (!body || typeof body !== 'object') return undefined;
    const operations = (body as { readonly operations?: unknown }).operations;
    if (!Array.isArray(operations)) return undefined;
    const firstPc = first.pc,
      lastPc = last.pc,
      lastNextPc = last.nextPc;
    if (
      typeof firstPc !== 'number' ||
      !Number.isFinite(firstPc) ||
      typeof lastPc !== 'number' ||
      !Number.isFinite(lastPc) ||
      typeof lastNextPc !== 'number' ||
      !Number.isFinite(lastNextPc)
    )
      return undefined;
    return `${count}:${shapeNumber(firstPc)}:${shapeNumber(lastPc)}:${shapeNumber(lastNextPc)}:${operations.length}`;
  } catch {
    return undefined;
  }
}
function shapeNumber(value: number): string {
  return Object.is(value, -0) ? '-0' : String(value);
}
function rememberBoundShape(definition: DeviceIR, block: BlockIR, shape: string | undefined): void {
  if (shape === undefined) return;
  let cache = boundBlockShapes.get(definition);
  if (cache === undefined) {
    cache = { buckets: new Map(), count: 0 };
    boundBlockShapes.set(definition, cache);
  }
  let blocks = cache.buckets.get(shape);
  if (blocks === undefined) {
    if (cache.buckets.size >= BLOCK_SHAPE_BUCKETS) {
      const oldest = cache.buckets.entries().next();
      if (!oldest.done) {
        cache.count -= oldest.value[1].length;
        cache.buckets.delete(oldest.value[0]);
      }
    }
    blocks = [];
    cache.buckets.set(shape, blocks);
  }
  if (blocks.includes(block)) return;
  blocks.push(block);
  cache.count++;
  while (blocks.length > BLOCK_SHAPE_PER_BUCKET) {
    blocks.shift();
    cache.count--;
  }
  while (cache.count > BLOCK_SHAPE_BLOCKS) {
    const oldest = cache.buckets.entries().next();
    if (oldest.done) break;
    const [key, entries] = oldest.value;
    entries.shift();
    cache.count--;
    if (!entries.length) cache.buckets.delete(key);
  }
}
function reusedBoundBlock(
  definition: DeviceIR,
  input: unknown,
  digest: string,
): BlockIR | undefined {
  const blocks = boundBlockDigests.get(definition)?.get(digest);
  if (blocks === undefined) return undefined;
  // A digest is only a filter; collisions must fall through to full validation.
  for (const block of blocks) if (sameIR(input, block)) return block;
  return undefined;
}
function rememberBoundDigest(
  definition: DeviceIR,
  block: BlockIR,
  digest: string | undefined,
): void {
  if (digest === undefined) return;
  let buckets = boundBlockDigests.get(definition);
  if (buckets === undefined) {
    buckets = new Map();
    boundBlockDigests.set(definition, buckets);
  }
  let blocks = buckets.get(digest);
  if (blocks === undefined) {
    if (buckets.size >= BLOCK_DIGEST_BUCKETS) {
      const oldest = buckets.keys().next();
      if (!oldest.done) buckets.delete(oldest.value);
    }
    blocks = [];
    buckets.set(digest, blocks);
  }
  if (blocks.includes(block)) return;
  blocks.push(block);
  let total = 0;
  for (const entries of buckets.values()) total += entries.length;
  while (total > BLOCK_DIGEST_BLOCKS) {
    const oldest = buckets.entries().next();
    if (oldest.done) break;
    const [key, entries] = oldest.value;
    entries.shift();
    total--;
    if (!entries.length) buckets.delete(key);
  }
}

export function validateDeviceIR(input: unknown): DeviceIR {
  const cached = remembered(validatedDevices, input);
  if (cached !== undefined) return cached;
  const captured = snapshot(input);
  try {
    deviceSchema(captured);
    const validator = new Validator(captured);
    validator.validateDevice();
    const result = captured as unknown as DeviceIR;
    deviceIndexes.set(result, validator.index);
    remember(validatedDevices, input, result);
    return result;
  } catch (error) {
    return locateError(error, captured);
  }
}

const validatedJitExtensions = new WeakMap<
  DeviceIR,
  WeakMap<readonly FunctionDeclaration[], DeviceIR>
>();
const capturedJitFunctionTables = new WeakSet<readonly FunctionDeclaration[]>();
const schemaCheckedJitTables = new WeakSet<readonly FunctionDeclaration[]>();

function freezeTrustedIR<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) freezeTrustedIR(value[i]);
    return Object.freeze(value);
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) freezeTrustedIR(obj[key]);
  }
  return Object.freeze(value);
}

/**
 * Bind a JIT-local function table to a validated device. The base can only refer
 * to its existing names, so the extension can reuse its frozen declarations.
 */
export function validateJitFunctions(
  device: DeviceIR,
  functions: readonly FunctionDeclaration[],
): DeviceIR {
  const base = validateDeviceIR(device);
  if (functions.length === 0) return base;

  const immutable = capturedJitFunctionTables.has(functions);
  if (immutable) {
    const cached = validatedJitExtensions.get(base)?.get(functions);
    if (cached !== undefined) return cached;
  }

  try {
    const extension = validateJitFunctionExtension(base, functions);
    if (extension !== undefined) {
      if (immutable) {
        let byTable = validatedJitExtensions.get(base);
        if (byTable === undefined) {
          byTable = new WeakMap();
          validatedJitExtensions.set(base, byTable);
        }
        byTable.set(functions, extension);
      }
      return extension;
    }
  } catch (error) {
    if (!(error instanceof BuildError)) throw error;
  }
  // Keep diagnostic precedence and absolute paths from the full-device validator.
  return validateDeviceIR({ ...base, declarations: base.declarations.concat(functions) });
}

/** Reuse the immutable snapshot when the local Builder hands its table to binding. */
export function captureJitFunctionTable(
  functions: readonly FunctionDeclaration[],
): readonly FunctionDeclaration[] {
  if (capturedJitFunctionTables.has(functions)) return functions;
  const captured = snapshot(functions);
  capturedJitFunctionTables.add(captured);
  return captured;
}

/**
 * In-place freeze for freshly constructed Builder-owned JIT function tables whose
 * operations were already schema-checked on emission. Avoids snapshot() cloning
 * and redundant deviceSchema() re-traversal in validateJitFunctions().
 */
export function captureBuiltJitFunctionTable(
  functions: readonly FunctionDeclaration[],
): readonly FunctionDeclaration[] {
  const frozen = freezeTrustedIR(functions);
  capturedJitFunctionTables.add(frozen);
  schemaCheckedJitTables.add(frozen);
  return frozen;
}

function validateJitFunctionExtension(
  base: DeviceIR,
  functions: readonly FunctionDeclaration[],
): DeviceIR | undefined {
  const added = captureJitFunctionTable(functions);
  if (!schemaCheckedJitTables.has(added)) {
    const extension = {
      kind: 'device',
      name: base.name,
      declarations: added,
    };
    deviceSchema(extension);
  }
  if (!added.every((entry) => entry.kind === 'function')) return undefined;

  const index = new DeclarationIndex(deviceIndexes.get(base));
  const model: DeviceIR = Object.freeze({
    ...base,
    declarations: Object.freeze(base.declarations.concat(added)),
  });
  const validator = new Validator(model, index);
  const names = new Set<string>();
  for (const [i, fn] of added.entries()) {
    const path = ['declarations', base.declarations.length + i];
    validator.name(fn.name, [...path, 'name']);
    if (index.declarations.has(fn.name)) return undefined;
    index.declarations.set(fn.name, fn);
    index.paths.set(fn.name, path);
    index.functions.set(fn.name, fn);
    names.add(fn.name);
  }
  // Appended names can make an existing parameter or reaction binding illegal.
  for (const declaration of base.declarations) {
    if (declaration.kind === 'function' && declaration.params.some(({ name }) => names.has(name)))
      return undefined;
    if (
      declaration.kind === 'reaction' &&
      (names.has(declaration.previous) ||
        names.has(declaration.current) ||
        declaration.captures.some(({ name }) => names.has(name)))
    )
      return undefined;
  }
  validator.validateCallGraph(added);
  for (const fn of added) validator.validateFunction(fn, index.paths.get(fn.name)!);
  deviceIndexes.set(model, index);
  remember(validatedDevices, model, model);
  return model;
}

function capturedBlock(input: unknown): BlockIR {
  const captured = snapshot(input);
  try {
    blockSchema(captured);
    return captured as unknown as BlockIR;
  } catch (error) {
    return locateError(error, captured);
  }
}
function validateStructure(captured: BlockIR): void {
  try {
    new Validator().validateBlock(captured);
  } catch (error) {
    return locateError(error, captured);
  }
}
function rememberBound(captured: BlockIR, definition: DeviceIR): void {
  let definitions = boundBlocks.get(captured);
  if (!definitions) {
    definitions = new WeakSet<DeviceIR>();
    boundBlocks.set(captured, definitions);
  }
  definitions.add(definition);
}
export function validateBlockIR(input: unknown): BlockIR {
  const cached = remembered(validatedBlocks, input);
  if (cached !== undefined) return cached;
  const captured = capturedBlock(input);
  validateStructure(captured);
  remember(validatedBlocks, input, captured);
  return captured;
}
/** Adds instance-definition reference and function-signature checks to a structurally valid block. */
export function validateBoundBlockIR(input: unknown, device: DeviceIR): BlockIR {
  try {
    const cachedBlock = remembered(validatedBlocks, input);
    const definition = remembered(validatedDevices, device);
    const shape = cachedBlock === undefined ? cheapShapeKey(input) : undefined;
    let digest: string | undefined;
    let candidates: readonly BlockIR[] | undefined;
    if (cachedBlock === undefined && definition !== undefined && shape !== undefined) {
      candidates = boundBlockShapes.get(definition)?.buckets.get(shape);
      // A first-seen shape validates without paying for a full structural digest. Only a
      // repeated shape computes the digest and tries the existing digest/confirmation path.
      if (candidates !== undefined && candidates.length) {
        digest = structuralDigest(input);
        if (digest !== undefined) {
          const reused = reusedBoundBlock(definition, input, digest);
          if (reused !== undefined) {
            remember(validatedBlocks, input, reused);
            return reused;
          }
          // The first block under a new shape has no digest yet; confirm against the shape
          // bucket so the first repeat still reuses it, then promote it into the digest cache.
          for (const block of candidates)
            if (sameIR(input, block)) {
              remember(validatedBlocks, input, block);
              rememberBoundDigest(definition, block, digest);
              return block;
            }
        }
      }
    }
    const captured = cachedBlock ?? capturedBlock(input);
    const key = shape ?? cheapShapeKey(captured);
    if (definition === undefined) {
      // Original order: standalone structure, device validation, then binding. Never inspect an
      // uncached device before the standalone pass; a structurally invalid block must not
      // validate or cache the device.
      if (cachedBlock === undefined) {
        validateStructure(captured);
        remember(validatedBlocks, input, captured);
      }
      const validated = validateDeviceIR(device);
      if (boundBlocks.get(captured)?.has(validated)) {
        rememberBoundShape(validated, captured, key);
        return captured;
      }
      new Validator(validated).validateBlock(captured);
      rememberBound(captured, validated);
      rememberBoundShape(validated, captured, key);
      return captured;
    }
    // Only a canonical, already validated device may run ahead of the standalone pass.
    if (boundBlocks.get(captured)?.has(definition)) {
      rememberBoundShape(definition, captured, key);
      return captured;
    }
    try {
      new Validator(definition).validateBlock(captured);
    } catch (error) {
      // Preserve the original diagnostic precedence and location on failure.
      if (cachedBlock === undefined) {
        validateStructure(captured);
        remember(validatedBlocks, input, captured);
      }
      throw error;
    }
    if (cachedBlock === undefined) remember(validatedBlocks, input, captured);
    rememberBound(captured, definition);
    rememberBoundShape(definition, captured, key);
    if (digest !== undefined) rememberBoundDigest(definition, captured, digest);
    return captured;
  } catch (error) {
    if (error instanceof BuildError) {
      const bound = new BuildError(
        error.diagnostics.map((d) => ({ ...d, phase: 'bind' as DiagnosticPhase })) as [
          Diagnostic,
          ...Diagnostic[],
        ],
      );
      const runtimeCode = Object.getOwnPropertyDescriptor(error, 'code');
      if (runtimeCode?.value === 'CHANNEL_CONSUMER_CONFLICT')
        Object.defineProperty(bound, 'code', runtimeCode);
      throw bound;
    }
    throw error;
  }
}
