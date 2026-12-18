import { fail } from './errors.js';
import type {
  BlockIR,
  DeviceIR,
  InputPath,
  OperationIR,
  RegionIR,
  SourceRange,
  ValueTypeIR,
} from './ir.js';

// Schema nodes are untrusted until this pass has checked every field.
export type Node = Record<string, unknown>;
export const builtins: Readonly<Record<string, readonly string[]>> = Object.freeze({
  Logic: ['low', 'high', 'unknown'],
  SampleStatus: ['valid', 'floating'],
  Overflow: ['drop_new', 'drop_oldest', 'error'],
});
export const unary = ['positive', 'negate', 'not', 'bitNot'];
export const binary = [
  'add',
  'subtract',
  'multiply',
  'divide',
  'remainder',
  'power',
  'lessThan',
  'lessThanOrEqual',
  'greaterThan',
  'greaterThanOrEqual',
  'equal',
  'notEqual',
  'concat',
  'bitAnd',
  'bitOr',
  'bitXor',
  'shiftLeft',
  'shiftRight',
  'shiftRightUnsigned',
];
export const numeric = [
  'isNaN',
  'isFinite',
  'isInteger',
  'isSafeInteger',
  'abs',
  'floor',
  'ceil',
  'trunc',
  'round',
  'sqrt',
  'min',
  'max',
  'pow',
];
export const loads = [
  'load8',
  'load16le',
  'load16be',
  'load32le',
  'load32be',
  'loadF32le',
  'loadF64le',
];
export const stores = [
  'store8',
  'store16le',
  'store16be',
  'store32le',
  'store32be',
  'storeF32le',
  'storeF64le',
];
const valueKinds = ['number', 'bool', 'string', 'bytes', 'sample', 'intent', 'enum', 'record'];
const primitiveValueKinds = new Set(['number', 'bool', 'string', 'bytes', 'sample', 'intent']);
const unarySet = new Set(unary);
const binarySet = new Set(binary);
const numericSet = new Set(numeric);
const readResourceSet = new Set(['property', 'const', 'state', 'derived']);
const readResources = ['property', 'const', 'state', 'derived'] as const;
const reactionBindings = ['previous', 'current'] as const;
const stateOnly = ['state'] as const;
const refKinds = ['pin', 'memory', 'parameter'] as const;
const refParamResources = ['pin', 'memory'] as const;
const trapReasons = ['software-breakpoint', 'exception'] as const;
const patternKinds = ['number', 'bool', 'string', 'enum', 'none'] as const;
const constantKinds = ['number', 'bool', 'string', 'bytes', 'enum', 'record', 'none'] as const;
const EMPTY_FIELDS: readonly string[] = [];
const OP_ID_KEYS = [
  'value',
  'left',
  'right',
  'condition',
  'initial',
  'offset',
  'length',
  'resistance',
  'duration',
  'target',
  'delay',
  'pc',
] as const;

type PathStack = (string | number)[];
function pathWith(p: InputPath, key?: string | number): InputPath {
  return key === undefined ? p.slice() : [...p, key];
}

export function object(value: unknown, path: InputPath): asserts value is Node {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail('IR_SCHEMA', 'Expected a data object.', path.slice());
}
function checkExtraKeys(
  n: Node,
  required: readonly string[],
  optional: readonly string[],
  p: InputPath,
  located: boolean,
  hasKind: boolean,
  hasResult: boolean,
): void {
  for (const key in n) {
    if (!Object.hasOwn(n, key)) continue;
    if (located && key === 'source') continue;
    if (hasKind && key === 'kind') continue;
    if (hasResult && (key === 'result' || key === 'type')) continue;
    if (required.includes(key)) continue;
    if (optional.length > 0 && optional.includes(key)) continue;
    fail('IR_SCHEMA', `Unexpected field ${key}.`, [...p, key]);
  }
}
export function fields(
  n: Node,
  required: readonly string[],
  optional: readonly string[],
  p: InputPath,
  located = true,
): void {
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    if (!Object.hasOwn(n, key)) fail('IR_SCHEMA', `Missing field ${key}.`, [...p, key]);
  }
  checkExtraKeys(n, required, optional, p, located, false, false);
  if (Object.hasOwn(n, 'source')) {
    const stack = p as PathStack;
    stack.push('source');
    source(n.source, stack);
    stack.pop();
  }
}
function opFields(
  n: Node,
  required: readonly string[],
  optional: readonly string[],
  hasResult: boolean,
  p: PathStack,
): void {
  if (!Object.hasOwn(n, 'kind')) fail('IR_SCHEMA', 'Missing field kind.', [...p, 'kind']);
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    if (!Object.hasOwn(n, key)) fail('IR_SCHEMA', `Missing field ${key}.`, [...p, key]);
  }
  if (hasResult) {
    if (!Object.hasOwn(n, 'result')) fail('IR_SCHEMA', 'Missing field result.', [...p, 'result']);
    if (!Object.hasOwn(n, 'type')) fail('IR_SCHEMA', 'Missing field type.', [...p, 'type']);
  }
  checkExtraKeys(n, required, optional, p, true, true, hasResult);
  if (Object.hasOwn(n, 'source')) {
    p.push('source');
    source(n.source, p);
    p.pop();
  }
}
export function text(v: unknown, p: InputPath): asserts v is string {
  if (typeof v !== 'string') fail('IR_SCHEMA', 'Expected a string.', p.slice());
}
function textKey(v: unknown, key: string, p: InputPath): asserts v is string {
  if (typeof v !== 'string') fail('IR_SCHEMA', 'Expected a string.', pathWith(p, key));
}
export function bool(v: unknown, p: InputPath): void {
  if (typeof v !== 'boolean') fail('IR_SCHEMA', 'Expected a boolean.', p.slice());
}
function boolKey(v: unknown, key: string, p: InputPath): void {
  if (typeof v !== 'boolean') fail('IR_SCHEMA', 'Expected a boolean.', pathWith(p, key));
}
export function num(v: unknown, p: InputPath): void {
  if (typeof v !== 'number') fail('IR_SCHEMA', 'Expected a number.', p.slice());
}
export function id(v: unknown, p: InputPath): void {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
    fail('IR_SCHEMA', 'Expected a nonnegative safe integer.', p.slice());
}
function idKey(v: unknown, key: string, p: InputPath): void {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
    fail('IR_SCHEMA', 'Expected a nonnegative safe integer.', pathWith(p, key));
}
export function choice<const Choices extends readonly string[]>(
  v: unknown,
  choices: Choices,
  p: InputPath,
): asserts v is Choices[number] {
  if (!choices.includes(v as string))
    fail('IR_SCHEMA', `Expected one of ${choices.join(', ')}.`, p.slice());
}
function choiceKey<const Choices extends readonly string[]>(
  v: unknown,
  choices: Choices,
  key: string,
  p: InputPath,
): asserts v is Choices[number] {
  if (!choices.includes(v as string))
    fail('IR_SCHEMA', `Expected one of ${choices.join(', ')}.`, pathWith(p, key));
}
function choiceSetKey(
  v: unknown,
  set: ReadonlySet<string>,
  choices: readonly string[],
  key: string,
  p: InputPath,
): void {
  if (typeof v !== 'string' || !set.has(v))
    fail('IR_SCHEMA', `Expected one of ${choices.join(', ')}.`, pathWith(p, key));
}
export function list(
  v: unknown,
  p: InputPath,
  visit: (v: unknown, p: InputPath) => void,
): asserts v is unknown[] {
  if (!Array.isArray(v)) fail('IR_SCHEMA', 'Expected an array.', p.slice());
  const stack = p as PathStack;
  for (let i = 0; i < v.length; i++) {
    stack.push(i);
    visit(v[i], stack);
    stack.pop();
  }
}
export function source(v: unknown, p: InputPath): void {
  object(v, p);
  const hasUri = Object.hasOwn(v, 'uri');
  for (const key of Object.keys(v))
    if (!['uri', 'range', 'label'].includes(key))
      fail('IR_SCHEMA', 'Invalid source field.', [...p, key]);
  if (Object.hasOwn(v, 'label')) text(v.label, [...p, 'label']);
  if (!hasUri) {
    if (!Object.hasOwn(v, 'label') || Object.hasOwn(v, 'range'))
      fail('IR_SCHEMA', 'Source requires a label or URI and range.', p);
    return;
  }
  text(v.uri, [...p, 'uri']);
  object(v.range, [...p, 'range']);
  const r = v.range;
  for (const key of Object.keys(r))
    if (!['start', 'end'].includes(key))
      fail('IR_SCHEMA', 'Invalid range field.', [...p, 'range', key]);
  for (const key of ['start', 'end']) {
    const position = r[key];
    object(position, [...p, 'range', key]);
    for (const k of Object.keys(position))
      if (!['line', 'column'].includes(k))
        fail('IR_SCHEMA', 'Invalid position field.', [...p, 'range', key, k]);
    for (const k of ['line', 'column'])
      if (!Number.isSafeInteger(position[k]) || (position[k] as number) < 1)
        fail('IR_SCHEMA', 'Positions start at one.', [...p, 'range', key, k]);
  }
  const { start, end } = r as unknown as SourceRange;
  if (end.line < start.line || (end.line === start.line && end.column < start.column))
    fail('IR_SCHEMA', 'Source range is reversed.', p);
}
export function valueType(v: unknown, p: InputPath, optional = true): asserts v is ValueTypeIR {
  object(v, p);
  const kind = v.kind;
  if (typeof kind === 'string' && primitiveValueKinds.has(kind)) {
    for (const key in v) {
      if (!Object.hasOwn(v, key) || key === 'kind') continue;
      if (key === 'source') {
        const stack = p as PathStack;
        stack.push('source');
        source(v.source, stack);
        stack.pop();
        fail('IR_SCHEMA', 'Type descriptors cannot carry source information.', p.slice());
      }
      fail('IR_SCHEMA', `Unexpected field ${key}.`, [...p, key]);
    }
    return;
  }
  const stack = p as PathStack;
  if (kind === 'optional' && optional) {
    fields(v, ['kind', 'inner'], EMPTY_FIELDS, stack);
    stack.push('inner');
    valueType(v.inner, stack, false);
    stack.pop();
  } else {
    choiceKey(kind, valueKinds, 'kind', stack);
    const named = kind === 'enum' || kind === 'record';
    fields(v, named ? ['kind', 'name'] : ['kind'], EMPTY_FIELDS, stack);
    if (named) textKey(v.name, 'name', stack);
  }
  if (Object.hasOwn(v, 'source'))
    fail('IR_SCHEMA', 'Type descriptors cannot carry source information.', p.slice());
}
function ref(v: unknown, p: InputPath, category?: string): void {
  object(v, p);
  if (Object.hasOwn(v, 'source'))
    fail('IR_SCHEMA', 'Resource references cannot carry source information.', p.slice());
  choiceKey(v.kind, refKinds, 'kind', p);
  if (v.kind === 'parameter') {
    fields(v, ['kind', 'resource', 'index'], EMPTY_FIELDS, p);
    choiceKey(v.resource, refParamResources, 'resource', p);
    idKey(v.index, 'index', p);
    if (category && v.resource !== category)
      fail('IR_REFERENCE', 'Resource category does not match.', p.slice());
  } else {
    fields(v, ['kind', 'name'], EMPTY_FIELDS, p);
    textKey(v.name, 'name', p);
    if (category && v.kind !== category)
      fail('IR_REFERENCE', 'Resource category does not match.', p.slice());
  }
}
function constant(v: unknown, p: InputPath, pattern = false): void {
  object(v, p);
  if (Object.hasOwn(v, 'source'))
    fail('IR_SCHEMA', 'Constants and patterns cannot carry source information.', p.slice());
  const kind = v.kind;
  if (kind === 'number') {
    fields(v, ['kind', 'value'], EMPTY_FIELDS, p);
    if (typeof v.value !== 'number') fail('IR_SCHEMA', 'Expected a number.', [...p, 'value']);
    if (pattern && !Number.isFinite(v.value))
      fail('IR_CONTROL_FLOW', 'Numeric match patterns must be finite.', p.slice());
    return;
  }
  const choices = pattern ? patternKinds : constantKinds;
  choiceKey(kind, choices, 'kind', p);
  const stack = p as PathStack;
  switch (kind) {
    case 'none':
      fields(v, ['kind'], EMPTY_FIELDS, p);
      break;
    case 'enum':
      fields(v, ['kind', 'name', 'member'], EMPTY_FIELDS, p);
      textKey(v.name, 'name', p);
      textKey(v.member, 'member', p);
      break;
    case 'record':
      fields(v, ['kind', 'name', 'fields'], EMPTY_FIELDS, p);
      textKey(v.name, 'name', p);
      stack.push('fields');
      list(v.fields, stack, (f, q) => {
        object(f, q);
        fields(f, ['name', 'value'], EMPTY_FIELDS, q);
        textKey(f.name, 'name', q);
        if (typeof f.value !== 'number' && typeof f.value !== 'boolean')
          fail('IR_SCHEMA', 'Expected a number or boolean field.', [...q, 'value']);
      });
      stack.pop();
      break;
    case 'bytes':
      fields(v, ['kind', 'value'], EMPTY_FIELDS, p);
      stack.push('value');
      list(v.value, stack, (n, q) => {
        if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 255)
          fail('IR_SCHEMA', 'Expected a byte.', q.slice());
      });
      stack.pop();
      break;
    default:
      fields(v, ['kind', 'value'], EMPTY_FIELDS, p);
      if (kind === 'bool') boolKey(v.value, 'value', p);
      else textKey(v.value, 'value', p);
  }
}
type BuiltRegions = WeakSet<RegionIR>;

export function region(v: unknown, p: InputPath, built?: BuiltRegions): void {
  object(v, p);
  fields(v, ['operations'], EMPTY_FIELDS, p);
  // Only the Builder passes its private set here. Each operation in such a region
  // was checked when emitted; finalization still walks the entire captured IR.
  if (built?.has(v as unknown as RegionIR)) return;
  const stack = p as PathStack;
  stack.push('operations');
  list(v.operations, stack, operation);
  stack.pop();
}
function computation(v: unknown, p: InputPath, built?: BuiltRegions): void {
  object(v, p);
  fields(v, ['type', 'body'], EMPTY_FIELDS, p);
  const stack = p as PathStack;
  stack.push('type');
  valueType(v.type, stack);
  stack.pop();
  stack.push('body');
  region(v.body, stack, built);
  stack.pop();
}
const F_CONSTANT = ['constant'] as const;
const F_READ = ['resource', 'name'] as const;
const F_INDEX_ONLY = ['index'] as const;
const F_BINDING = ['binding'] as const;
const F_UNARY = ['operator', 'value'] as const;
const F_BINARY = ['operator', 'left', 'right'] as const;
const F_NUMERIC = ['builtin', 'args'] as const;
const F_FIELDS = ['fields'] as const;
const F_FIELD = ['value', 'field'] as const;
const F_ELEMENTS = ['elements'] as const;
const F_VALUE = ['value'] as const;
const F_VALUE_INDEX = ['value', 'index'] as const;
const F_LOCAL = ['local'] as const;
const F_LOCAL_DECL = ['local', 'type', 'initial'] as const;
const F_LOCAL_WRITE = ['local', 'value'] as const;
const F_WRITE = ['resource', 'name', 'value'] as const;
const F_MEMORY = ['memory'] as const;
const F_LOAD = ['memory', 'offset'] as const;
const F_STORE = ['memory', 'offset', 'value'] as const;
const F_COPY_BYTES = ['memory', 'offset', 'length'] as const;
const F_PIN = ['pin'] as const;
const F_RESISTOR = ['to', 'resistance'] as const;
const F_VALUES = ['values'] as const;
const F_LEFT_RIGHT = ['left', 'right'] as const;
const F_WRITE_INTENT = ['pin', 'value'] as const;
const F_CALL = ['name', 'pure', 'args'] as const;
const F_SEND = ['channel', 'value'] as const;
const F_NOTIFY = ['notification'] as const;
const F_CHANNEL = ['channel'] as const;
const F_IF = ['condition', 'yes'] as const;
const F_IF_OPT = ['no'] as const;
const F_MATCH = ['value', 'arms'] as const;
const F_MATCH_OPT = ['otherwise'] as const;
const F_WHILE = ['test', 'body'] as const;
const F_BODY = ['body'] as const;
const F_SELECT = ['condition', 'yes', 'no'] as const;
const F_ASSERT = ['condition'] as const;
const F_ASSERT_OPT = ['message'] as const;
const F_DURATION = ['duration'] as const;
const F_PREDICATE = ['predicate'] as const;
const F_REDIRECT = ['target', 'delay'] as const;
const F_DEBUG_TRAP = ['filter', 'reason'] as const;
const F_DEBUG_TRAP_OPT = ['detail', 'pc'] as const;

export function operation(
  v: unknown,
  p: InputPath,
  built?: BuiltRegions,
): asserts v is OperationIR {
  const stack: PathStack = p.length === 0 ? [] : (p as PathStack);
  object(v, stack);
  textKey(v.kind, 'kind', stack);
  let required: readonly string[] = EMPTY_FIELDS;
  let optional: readonly string[] = EMPTY_FIELDS;
  let result = false;
  switch (v.kind) {
    case 'constant':
      required = F_CONSTANT;
      result = true;
      stack.push('constant');
      constant(v.constant, stack);
      stack.pop();
      break;
    case 'read':
      required = F_READ;
      result = true;
      choiceSetKey(v.resource, readResourceSet, readResources, 'resource', stack);
      textKey(v.name, 'name', stack);
      break;
    case 'parameter':
    case 'reactionCapture':
      required = F_INDEX_ONLY;
      result = true;
      idKey(v.index, 'index', stack);
      break;
    case 'reactionValue':
      required = F_BINDING;
      result = true;
      choiceKey(v.binding, reactionBindings, 'binding', stack);
      break;
    case 'unary':
      required = F_UNARY;
      result = true;
      choiceSetKey(v.operator, unarySet, unary, 'operator', stack);
      break;
    case 'binary':
      required = F_BINARY;
      result = true;
      choiceSetKey(v.operator, binarySet, binary, 'operator', stack);
      break;
    case 'numeric':
      required = F_NUMERIC;
      result = true;
      choiceSetKey(v.builtin, numericSet, numeric, 'builtin', stack);
      stack.push('args');
      list(v.args, stack, id);
      stack.pop();
      break;
    case 'record':
      required = F_FIELDS;
      result = true;
      stack.push('fields');
      list(v.fields, stack, (f, q) => {
        object(f, q);
        fields(f, ['name', 'value'], EMPTY_FIELDS, q);
        textKey(f.name, 'name', q);
        idKey(f.value, 'value', q);
      });
      stack.pop();
      break;
    case 'field':
      required = F_FIELD;
      result = true;
      textKey(v.field, 'field', stack);
      break;
    case 'bytes':
      required = F_ELEMENTS;
      result = true;
      stack.push('elements');
      list(v.elements, stack, id);
      stack.pop();
      break;
    case 'length':
    case 'optional':
    case 'isNone':
    case 'nonNull':
      required = F_VALUE;
      result = true;
      break;
    case 'index':
      required = F_VALUE_INDEX;
      result = true;
      idKey(v.index, 'index', stack);
      break;
    case 'localRead':
      required = F_LOCAL;
      result = true;
      idKey(v.local, 'local', stack);
      break;
    case 'local':
      required = F_LOCAL_DECL;
      idKey(v.local, 'local', stack);
      stack.push('type');
      valueType(v.type, stack);
      stack.pop();
      break;
    case 'localWrite':
      required = F_LOCAL_WRITE;
      idKey(v.local, 'local', stack);
      break;
    case 'write':
      required = F_WRITE;
      choiceKey(v.resource, stateOnly, 'resource', stack);
      textKey(v.name, 'name', stack);
      break;
    case 'memoryLength':
      required = F_MEMORY;
      result = true;
      stack.push('memory');
      ref(v.memory, stack, 'memory');
      stack.pop();
      break;
    case 'load8':
    case 'load16le':
    case 'load16be':
    case 'load32le':
    case 'load32be':
    case 'loadF32le':
    case 'loadF64le':
      required = F_LOAD;
      result = true;
      stack.push('memory');
      ref(v.memory, stack, 'memory');
      stack.pop();
      break;
    case 'store8':
    case 'store16le':
    case 'store16be':
    case 'store32le':
    case 'store32be':
    case 'storeF32le':
    case 'storeF64le':
      required = F_STORE;
      stack.push('memory');
      ref(v.memory, stack, 'memory');
      stack.pop();
      break;
    case 'copyBytes':
      required = F_COPY_BYTES;
      result = true;
      stack.push('memory');
      ref(v.memory, stack, 'memory');
      stack.pop();
      break;
    case 'readSample':
      required = F_PIN;
      result = true;
      stack.push('pin');
      ref(v.pin, stack, 'pin');
      stack.pop();
      break;
    case 'resistor':
      required = F_RESISTOR;
      result = true;
      stack.push('to');
      ref(v.to, stack, 'pin');
      stack.pop();
      break;
    case 'combineIntents':
      required = F_VALUES;
      result = true;
      stack.push('values');
      list(v.values, stack, id);
      stack.pop();
      break;
    case 'refEqual':
      required = F_LEFT_RIGHT;
      result = true;
      stack.push('left');
      ref(v.left, stack);
      stack.pop();
      stack.push('right');
      ref(v.right, stack);
      stack.pop();
      break;
    case 'writeIntent':
      required = F_WRITE_INTENT;
      stack.push('pin');
      ref(v.pin, stack, 'pin');
      stack.pop();
      break;
    case 'call':
    case 'callValue':
      required = F_CALL;
      result = v.kind === 'callValue';
      textKey(v.name, 'name', stack);
      boolKey(v.pure, 'pure', stack);
      stack.push('args');
      list(v.args, stack, (a, q) => {
        object(a, q);
        if (a.kind === 'value') {
          fields(a, ['kind', 'value'], EMPTY_FIELDS, q);
          idKey(a.value, 'value', q);
        } else ref(a, q);
      });
      stack.pop();
      break;
    case 'send':
      required = F_SEND;
      textKey(v.channel, 'channel', stack);
      break;
    case 'notify':
      required = F_NOTIFY;
      textKey(v.notification, 'notification', stack);
      break;
    case 'receive':
      required = F_CHANNEL;
      result = true;
      textKey(v.channel, 'channel', stack);
      break;
    case 'now':
    case 'random':
      result = true;
      break;
    case 'if':
      required = F_IF;
      optional = F_IF_OPT;
      stack.push('yes');
      region(v.yes, stack, built);
      stack.pop();
      if (Object.hasOwn(v, 'no')) {
        stack.push('no');
        region(v.no, stack, built);
        stack.pop();
      }
      break;
    case 'match':
      required = F_MATCH;
      optional = F_MATCH_OPT;
      stack.push('arms');
      list(v.arms, stack, (a, q) => {
        const qStack = q as PathStack;
        object(a, qStack);
        fields(a, ['pattern', 'body'], EMPTY_FIELDS, qStack);
        qStack.push('pattern');
        constant(a.pattern, qStack, true);
        qStack.pop();
        qStack.push('body');
        region(a.body, qStack, built);
        qStack.pop();
      });
      stack.pop();
      if (Object.hasOwn(v, 'otherwise')) {
        stack.push('otherwise');
        region(v.otherwise, stack, built);
        stack.pop();
      }
      break;
    case 'while':
      required = F_WHILE;
      stack.push('test');
      computation(v.test, stack, built);
      stack.pop();
      stack.push('body');
      region(v.body, stack, built);
      stack.pop();
      break;
    case 'loop':
      required = F_BODY;
      stack.push('body');
      region(v.body, stack, built);
      stack.pop();
      break;
    case 'and':
    case 'or':
      required = F_LEFT_RIGHT;
      result = true;
      stack.push('right');
      computation(v.right, stack, built);
      stack.pop();
      break;
    case 'select':
      required = F_SELECT;
      result = true;
      stack.push('yes');
      computation(v.yes, stack, built);
      stack.pop();
      stack.push('no');
      computation(v.no, stack, built);
      stack.pop();
      break;
    case 'assert':
      required = F_ASSERT;
      optional = F_ASSERT_OPT;
      if (Object.hasOwn(v, 'message')) {
        stack.push('message');
        computation(v.message, stack, built);
        stack.pop();
      }
      break;
    case 'wait':
    case 'elapse':
      required = F_DURATION;
      break;
    case 'waitUntil':
      required = F_PREDICATE;
      textKey(v.predicate, 'predicate', stack);
      break;
    case 'redirect':
      required = F_REDIRECT;
      break;
    case 'debugTrap':
      required = F_DEBUG_TRAP;
      optional = F_DEBUG_TRAP_OPT;
      if (Object.hasOwn(v, 'filter')) {
        textKey(v.filter, 'filter', stack);
        if (v.filter === '')
          fail('IR_SCHEMA', 'Expected a non-empty string.', [...stack, 'filter']);
      }
      if (Object.hasOwn(v, 'reason')) choiceKey(v.reason, trapReasons, 'reason', stack);
      if (Object.hasOwn(v, 'detail')) textKey(v.detail, 'detail', stack);
      break;
    case 'return':
    case 'break':
    case 'continue':
    case 'stop':
      break;
    case 'returnValue':
    case 'yield':
      required = F_VALUE;
      break;
    default:
      fail('IR_SCHEMA', `Unknown operation ${v.kind}.`, [...stack, 'kind']);
  }
  opFields(v, required, optional, result, stack);
  if (result) {
    idKey(v.result, 'result', stack);
    stack.push('type');
    valueType(v.type, stack);
    stack.pop();
  }
  const kind = v.kind;
  for (let i = 0; i < OP_ID_KEYS.length; i++) {
    const key = OP_ID_KEYS[i]!;
    if (!Object.hasOwn(v, key)) continue;
    const val = v[key];
    if (typeof val !== 'object') {
      if (!(key === 'value' && (kind === 'constant' || kind === 'read'))) idKey(val, key, stack);
    } else if (kind !== 'refEqual' && kind !== 'and' && kind !== 'or') {
      fail('IR_SCHEMA', 'Expected a result identifier.', [...stack, key]);
    }
  }
}
export function deviceSchema(v: unknown): asserts v is DeviceIR {
  object(v, []);
  fields(v, ['kind', 'name', 'declarations'], [], []);
  choice(v.kind, ['device'], ['kind']);
  text(v.name, ['name']);
  list(v.declarations, ['declarations'], (d, p) => {
    object(d, p);
    text(d.kind, [...p, 'kind']);
    const required = ['kind'];
    let optional: string[] = [];
    if (!['start', 'assert'].includes(d.kind)) {
      required.push('name');
      text(d.name, [...p, 'name']);
    }
    switch (d.kind) {
      case 'enum':
        required.push('members');
        list(d.members, [...p, 'members'], text);
        break;
      case 'record':
        required.push('fields');
        list(d.fields, [...p, 'fields'], (f, q) => {
          object(f, q);
          fields(f, ['name', 'type'], [], q);
          text(f.name, [...q, 'name']);
          choice(f.type, ['number', 'bool'], [...q, 'type']);
        });
        break;
      case 'property':
        required.push('type');
        optional = ['default'];
        if (Object.hasOwn(d, 'default')) computation(d.default, [...p, 'default']);
        break;
      case 'const':
      case 'derived':
        required.push('type', 'value');
        computation(d.value, [...p, 'value']);
        break;
      case 'state':
        required.push('type', 'initial');
        computation(d.initial, [...p, 'initial']);
        break;
      case 'pin':
        optional = ['initial', 'low', 'high'];
        for (const k of optional) if (Object.hasOwn(d, k)) computation(d[k], [...p, k]);
        if (Object.hasOwn(d, 'low') !== Object.hasOwn(d, 'high'))
          fail('IR_SCHEMA', 'Pin thresholds must be provided together.', p);
        break;
      case 'memory':
        required.push('public', 'length');
        bool(d.public, [...p, 'public']);
        computation(d.length, [...p, 'length']);
        break;
      case 'channel':
        required.push('direction', 'type', 'capacity');
        optional = ['maxLength', 'overflow'];
        computation(d.capacity, [...p, 'capacity']);
        for (const k of optional) if (Object.hasOwn(d, k)) computation(d[k], [...p, k]);
        break;
      case 'notification':
        required.push('direction');
        break;
      case 'function':
        required.push('pure', 'params', 'body');
        optional = ['returns'];
        bool(d.pure, [...p, 'pure']);
        list(d.params, [...p, 'params'], (param, q) => {
          object(param, q);
          fields(param, ['name', 'type'], [], q);
          text(param.name, [...q, 'name']);
          object(param.type, [...q, 'type']);
          if (['pin', 'memory'].includes(param.type.kind as string))
            fields(param.type, ['kind'], [], [...q, 'type']);
          else valueType(param.type, [...q, 'type']);
        });
        if (Object.hasOwn(d, 'returns')) valueType(d.returns, [...p, 'returns']);
        region(d.body, [...p, 'body']);
        break;
      case 'start':
      case 'assert':
        required.push('body');
        region(d.body, [...p, 'body']);
        break;
      case 'on':
        required.push('sourcePath', 'body');
        list(d.sourcePath, [...p, 'sourcePath'], text);
        region(d.body, [...p, 'body']);
        break;
      case 'reaction':
        required.push('sourcePath', 'sourceType', 'previous', 'current', 'captures', 'body');
        list(d.sourcePath, [...p, 'sourcePath'], text);
        valueType(d.sourceType, [...p, 'sourceType']);
        text(d.previous, [...p, 'previous']);
        text(d.current, [...p, 'current']);
        list(d.captures, [...p, 'captures'], (c, q) => {
          object(c, q);
          fields(c, ['name', 'value'], [], q);
          text(c.name, [...q, 'name']);
          computation(c.value, [...q, 'value']);
        });
        region(d.body, [...p, 'body']);
        break;
      default:
        fail('IR_SCHEMA', `Unknown declaration ${d.kind}.`, [...p, 'kind']);
    }
    fields(d, required, optional, p);
    if (Object.hasOwn(d, 'type')) valueType(d.type, [...p, 'type']);
    if (['channel', 'notification'].includes(d.kind))
      choice(d.direction, ['input', 'output'], [...p, 'direction']);
  });
}
export function blockSchema(v: unknown): asserts v is BlockIR {
  object(v, []);
  fields(v, ['kind', 'instructions'], [], []);
  choice(v.kind, ['block'], ['kind']);
  list(v.instructions, ['instructions'], (instruction, p) => {
    object(instruction, p);
    fields(instruction, ['pc', 'nextPc', 'body'], [], p);
    for (const key of ['pc', 'nextPc'])
      if (typeof instruction[key] !== 'number' || !Number.isFinite(instruction[key]))
        fail('IR_SCHEMA', 'Instruction positions must be finite numbers.', [...p, key]);
    region(instruction.body, [...p, 'body']);
  });
  const instructions = v.instructions as BlockIR['instructions'];
  if (!instructions.length)
    fail('IR_JIT_BOUNDARY', 'A block requires at least one instruction.', ['instructions']);
  for (let i = 1; i < instructions.length; i++)
    if (instructions[i - 1]!.nextPc !== instructions[i]!.pc)
      fail('IR_JIT_BOUNDARY', 'Adjacent instruction boundaries do not match.', [
        'instructions',
        i,
        'pc',
      ]);
}
