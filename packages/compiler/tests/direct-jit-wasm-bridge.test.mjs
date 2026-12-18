import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import {
  BRIDGE_ERR_INVALID_INT,
  BRIDGE_ERR_NONE,
  BRIDGE_ERR_RANGE_OOB,
  BRIDGE_HDR_ANY_DIRTY,
  BRIDGE_HDR_ERROR_CODE,
  BRIDGE_HDR_FUSED_DISPATCHES_DELTA,
  BRIDGE_HDR_FUSED_SKIPS_DELTA,
  BRIDGE_HDR_MCU_PIN_COUNT,
  BRIDGE_HDR_NEED_PUBLISH,
  BRIDGE_HDR_STAGED_HANDLE,
  BRIDGE_HDR_STAGED_NEXT_LEVEL,
  BRIDGE_HDR_STAGED_OLD_PREV,
  BRIDGE_HDR_STAGED_PIN_IDX,
  BRIDGE_HDR_STAGED_SLOT,
  BRIDGE_HDR_SWITCHED_SOLVES_DELTA,
  BRIDGE_HDR_VERSION_EPOCH_DELTA,
  BRIDGE_PIN_STRIDE,
  BRIDGE_PIN_TABLE_OFFSET,
  PIN_LEVEL_HIGH,
  PIN_LEVEL_LOW,
  PIN_META_DIFF0_BIT,
  PIN_META_DIFF1_BIT,
  PIN_META_HAS_EDGE_GUARD_BIT,
  PIN_META_HAS_REQ_CURR_BIT,
  PIN_META_HAS_REQ_PREV_BIT,
  PIN_META_REACT_ENABLED_BIT,
  PIN_META_REACT_PIN_IN_NET_BIT,
  PIN_META_REQ_CURR_SHIFT,
  PIN_META_REQ_PREV_SHIFT,
  PIN_META_SLOT0_L0_SHIFT,
  PIN_META_SLOT0_L1_SHIFT,
  PIN_META_SLOT1_L0_SHIFT,
  PIN_META_SLOT1_L1_SHIFT,
  PIN_OFF_CUR_HANDLE,
  PIN_OFF_CUR_LEVEL0,
  PIN_OFF_CUR_LEVEL1,
  PIN_OFF_CUR_SLOT,
  PIN_OFF_DIRTY,
  PIN_OFF_ENABLED,
  PIN_OFF_HANDLE0,
  PIN_OFF_HANDLE1,
  PIN_OFF_IS_FUSED,
  PIN_OFF_META,
  PIN_OFF_REACT_FN_IDX,
  PIN_OFF_REACT_PREV,
  PIN_OFF_VER_DELTA1,
  compileDirectJit,
  compileWasmBoardBridge,
} from '../dist/index.js';

function packPinMeta({
  s0l0,
  s0l1,
  s1l0,
  s1l1,
  diff0 = s0l0 !== s1l0,
  diff1 = s0l1 !== s1l1,
  reactPinInNet = 1,
  hasEdgeGuard = false,
  hasReqPrev = false,
  reqPrev = 0,
  hasReqCurr = false,
  reqCurr = 0,
  hasForbidCurr = false,
  forbidCurr = 0,
  reactEnabled = false,
}) {
  return (
    ((s0l0 & 3) << PIN_META_SLOT0_L0_SHIFT) |
    ((s0l1 & 3) << PIN_META_SLOT0_L1_SHIFT) |
    ((s1l0 & 3) << PIN_META_SLOT1_L0_SHIFT) |
    ((s1l1 & 3) << PIN_META_SLOT1_L1_SHIFT) |
    (diff0 ? PIN_META_DIFF0_BIT : 0) |
    (diff1 ? PIN_META_DIFF1_BIT : 0) |
    (reactPinInNet ? PIN_META_REACT_PIN_IN_NET_BIT : 0) |
    (hasEdgeGuard ? PIN_META_HAS_EDGE_GUARD_BIT : 0) |
    (hasReqPrev ? PIN_META_HAS_REQ_PREV_BIT : 0) |
    ((reqPrev & 3) << PIN_META_REQ_PREV_SHIFT) |
    (hasReqCurr ? PIN_META_HAS_REQ_CURR_BIT : 0) |
    ((reqCurr & 3) << PIN_META_REQ_CURR_SHIFT) |
    (hasForbidCurr ? 1 << 18 : 0) |
    ((forbidCurr & 3) << 19) |
    (reactEnabled ? PIN_META_REACT_ENABLED_BIT : 0)
  );
}

function pinBaseI32(pinIdx) {
  return (BRIDGE_PIN_TABLE_OFFSET + pinIdx * BRIDGE_PIN_STRIDE) >>> 2;
}

function makeSimpleReactionIR() {
  // Peripheral reaction:
  // helper readD0() -> number = (readSample('d0').level === Logic.high ? 1 : 0) + (readSample('vdd').level === Logic.high ? 16 : 0)
  // if (previous === Logic.low && current === Logic.high && !readSample('cs').level === Logic.low) ... wait cs === low:
  //   val = callValue('readD0') + (flag ? 100 : 0) + round... no, load16le(gram, addr)
  //   store16le(gram, addr, val)
  //   write('addr', addr + 2)
  //   write('flag', !flag)
  const sampleOps = [
    { kind: 'readSample', pin: { kind: 'pin', name: 'd0' }, result: 0, type: { kind: 'sample' } },
    { kind: 'field', value: 0, field: 'level', result: 1, type: { kind: 'enum', name: 'Logic' } },
    {
      kind: 'constant',
      constant: { kind: 'enum', name: 'Logic', member: 'high' },
      result: 2,
      type: { kind: 'enum', name: 'Logic' },
    },
    {
      kind: 'binary',
      operator: 'equal',
      left: 1,
      right: 2,
      result: 3,
      type: { kind: 'bool' },
    },
    {
      kind: 'select',
      condition: 3,
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 1 },
              result: 4,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 4 },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 0 },
              result: 5,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 5 },
          ],
        },
      },
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'readSample', pin: { kind: 'pin', name: 'vdd' }, result: 7, type: { kind: 'sample' } },
    { kind: 'field', value: 7, field: 'level', result: 8, type: { kind: 'enum', name: 'Logic' } },
    {
      kind: 'binary',
      operator: 'equal',
      left: 8,
      right: 2,
      result: 9,
      type: { kind: 'bool' },
    },
    {
      kind: 'select',
      condition: 9,
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 16 },
              result: 10,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 10 },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 0 },
              result: 11,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 11 },
          ],
        },
      },
      result: 12,
      type: { kind: 'number' },
    },
    {
      kind: 'binary',
      operator: 'add',
      left: 6,
      right: 12,
      result: 13,
      type: { kind: 'number' },
    },
    { kind: 'returnValue', value: 13 },
  ];

  const bodyOps = [
    { kind: 'readSample', pin: { kind: 'pin', name: 'cs' }, result: 0, type: { kind: 'sample' } },
    { kind: 'field', value: 0, field: 'level', result: 1, type: { kind: 'enum', name: 'Logic' } },
    {
      kind: 'constant',
      constant: { kind: 'enum', name: 'Logic', member: 'low' },
      result: 2,
      type: { kind: 'enum', name: 'Logic' },
    },
    { kind: 'binary', operator: 'equal', left: 1, right: 2, result: 3, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 3,
      yes: {
        operations: [
          {
            kind: 'callValue',
            name: 'readBus',
            args: [],
            result: 4,
            type: { kind: 'number' },
          },
          { kind: 'read', resource: 'state', name: 'addr', result: 5, type: { kind: 'number' } },
          { kind: 'read', resource: 'state', name: 'flag', result: 6, type: { kind: 'bool' } },
          {
            kind: 'load16le',
            memory: { kind: 'memory', name: 'gram' },
            offset: 5,
            result: 7,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 4,
            right: 7,
            result: 8,
            type: { kind: 'number' },
          },
          {
            kind: 'select',
            condition: 6,
            yes: {
              type: { kind: 'number' },
              body: {
                operations: [
                  {
                    kind: 'constant',
                    constant: { kind: 'number', value: 100 },
                    result: 9,
                    type: { kind: 'number' },
                  },
                  { kind: 'yield', value: 9 },
                ],
              },
            },
            no: {
              type: { kind: 'number' },
              body: {
                operations: [
                  {
                    kind: 'constant',
                    constant: { kind: 'number', value: 0 },
                    result: 10,
                    type: { kind: 'number' },
                  },
                  { kind: 'yield', value: 10 },
                ],
              },
            },
            result: 11,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 8,
            right: 11,
            result: 12,
            type: { kind: 'number' },
          },
          {
            kind: 'store16le',
            memory: { kind: 'memory', name: 'gram' },
            offset: 5,
            value: 12,
          },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 2 },
            result: 13,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 5,
            right: 13,
            result: 14,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'addr', value: 14 },
          { kind: 'unary', operator: 'not', value: 6, result: 15, type: { kind: 'bool' } },
          { kind: 'write', name: 'flag', value: 15 },
        ],
      },
    },
  ];

  const functions = new Map([
    [
      'readBus',
      {
        kind: 'function',
        name: 'readBus',
        params: [],
        returnType: { kind: 'number' },
        body: { operations: sampleOps },
      },
    ],
  ]);

  return { body: { operations: bodyOps }, functions };
}

test('wasm bridge handles plain switched nets, edge-guarded fused reactions, dirty ranges, and OOB errors', () => {
  const { body, functions } = makeSimpleReactionIR();
  const bridge = compileWasmBoardBridge({
    mcuPinCount: 3, // 0=WR (fused), 1=CS (plain), 2=D0 (plain)
    extPinCount: 0,
    targets: [
      {
        stateNames: ['addr', 'flag'],
        stateKinds: ['number', 'bool'],
        constValues: new Map(),
        memoryNames: ['gram', 'unusedLarge'],
        memoryLengths: [32, 4 * 1024 * 1024],
        functions,
      },
    ],
    reactions: [
      {
        mcuPinIdx: 0,
        targetIdx: 0,
        body,
        pinSources: new Map([
          ['cs', { kind: 'mcuPin', mcuPinIdx: 1, side: 1 }],
          ['d0', { kind: 'mcuPin', mcuPinIdx: 2, side: 1 }],
          ['vdd', { kind: 'const', levelCode: PIN_LEVEL_HIGH }],
        ]),
      },
    ],
  });
  assert.ok(bridge);
  assert.deepEqual(bridge.compiledReactionIndices, [0]);
  assert.equal(bridge.targets[0].admitted, true);
  assert.equal(bridge.targets[0].memDataOffsets[1], -1);

  const instance = new globalThis.WebAssembly.Instance(bridge.module, {});
  const mem = instance.exports.memory;
  const i32 = new Int32Array(mem.buffer);
  const f64 = new Float64Array(mem.buffer);
  const u8 = new Uint8Array(mem.buffer);
  const writePinWasm = instance.exports.writePinWasm;
  const settleFusedWasm = instance.exports.settleFusedWasm;

  i32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
  i32[BRIDGE_HDR_MCU_PIN_COUNT >>> 2] = 3;

  // Initialize CS (pin 1, plain) and D0 (pin 2, plain)
  for (const p of [1, 2]) {
    const b = pinBaseI32(p);
    i32[b + (PIN_OFF_ENABLED >>> 2)] = 1;
    i32[b + (PIN_OFF_IS_FUSED >>> 2)] = 0;
    i32[b + (PIN_OFF_HANDLE0 >>> 2)] = 1; // low
    i32[b + (PIN_OFF_HANDLE1 >>> 2)] = 2; // high
    i32[b + (PIN_OFF_CUR_HANDLE >>> 2)] = 2;
    i32[b + (PIN_OFF_CUR_SLOT >>> 2)] = 1;
    i32[b + (PIN_OFF_CUR_LEVEL0 >>> 2)] = PIN_LEVEL_HIGH;
    i32[b + (PIN_OFF_CUR_LEVEL1 >>> 2)] = PIN_LEVEL_HIGH;
    i32[b + (PIN_OFF_META >>> 2)] = packPinMeta({
      s0l0: PIN_LEVEL_LOW,
      s0l1: PIN_LEVEL_LOW,
      s1l0: PIN_LEVEL_HIGH,
      s1l1: PIN_LEVEL_HIGH,
    });
  }

  // Initialize WR (pin 0, fused, rising edge guard)
  {
    const b = pinBaseI32(0);
    i32[b + (PIN_OFF_ENABLED >>> 2)] = 1;
    i32[b + (PIN_OFF_IS_FUSED >>> 2)] = 1;
    i32[b + (PIN_OFF_HANDLE0 >>> 2)] = 1; // low
    i32[b + (PIN_OFF_HANDLE1 >>> 2)] = 2; // high
    i32[b + (PIN_OFF_CUR_HANDLE >>> 2)] = 2;
    i32[b + (PIN_OFF_CUR_SLOT >>> 2)] = 1;
    i32[b + (PIN_OFF_CUR_LEVEL0 >>> 2)] = PIN_LEVEL_HIGH;
    i32[b + (PIN_OFF_CUR_LEVEL1 >>> 2)] = PIN_LEVEL_HIGH;
    i32[b + (PIN_OFF_REACT_PREV >>> 2)] = PIN_LEVEL_HIGH;
    i32[b + (PIN_OFF_REACT_FN_IDX >>> 2)] = 0;
    i32[b + (PIN_OFF_META >>> 2)] = packPinMeta({
      s0l0: PIN_LEVEL_LOW,
      s0l1: PIN_LEVEL_LOW,
      s1l0: PIN_LEVEL_HIGH,
      s1l1: PIN_LEVEL_HIGH,
      reactPinInNet: 1,
      hasEdgeGuard: true,
      hasReqPrev: true,
      reqPrev: PIN_LEVEL_LOW,
      hasReqCurr: true,
      reqCurr: PIN_LEVEL_HIGH,
      reactEnabled: true,
    });
  }

  const tLayout = bridge.targets[0];
  // Set initial target state: addr=4, flag=false; reset mem meta dirty range [len, 0]
  f64[tLayout.statesOffset >>> 3] = 4;
  f64[(tLayout.statesOffset >>> 3) + 1] = 0;
  const gramMetaI32 = tLayout.memMetaOffset >>> 2;
  i32[gramMetaI32] = 32;
  i32[gramMetaI32 + 1] = 0;
  i32[gramMetaI32 + 2] = 0;
  // Seed initial gram[4..5] = 0x0100 (256)
  u8[tLayout.memDataOffsets[0] + 4] = 0x00;
  u8[tLayout.memDataOffsets[0] + 5] = 0x01;

  // Uncached handle -> returns 2
  assert.equal(writePinWasm(1, 99, 1), 2);
  // Same handle -> no-op return 0
  assert.equal(writePinWasm(1, 2, 1), 0);
  assert.equal(i32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2], 0);

  // Pull CS low (pin 1, handle 1) and D0 high (already high -> handle 2)
  assert.equal(writePinWasm(1, 1, 1), 0);
  assert.equal(i32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2], 1);
  assert.equal(i32[BRIDGE_HDR_VERSION_EPOCH_DELTA >>> 2], 1);
  assert.equal(i32[pinBaseI32(1) + (PIN_OFF_CUR_LEVEL1 >>> 2)], PIN_LEVEL_LOW);
  assert.equal(i32[pinBaseI32(1) + (PIN_OFF_VER_DELTA1 >>> 2)], 1);

  // Pull WR low -> edgeGuard skips rising-only reaction -> returns 0 with skip delta = 1
  assert.equal(writePinWasm(0, 1, 1), 0);
  assert.equal(i32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2], 2);
  assert.equal(i32[BRIDGE_HDR_FUSED_DISPATCHES_DELTA >>> 2], 1);
  assert.equal(i32[BRIDGE_HDR_FUSED_SKIPS_DELTA >>> 2], 1);

  // Pull WR high -> edgeGuard matches -> returns 1 (staged)
  assert.equal(writePinWasm(0, 2, 1), 1);
  assert.equal(i32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2], 0);
  assert.equal(i32[BRIDGE_HDR_STAGED_HANDLE >>> 2], 2);
  assert.equal(i32[BRIDGE_HDR_STAGED_SLOT >>> 2], 1);
  assert.equal(i32[BRIDGE_HDR_STAGED_NEXT_LEVEL >>> 2], PIN_LEVEL_HIGH);
  assert.equal(i32[BRIDGE_HDR_STAGED_OLD_PREV >>> 2], PIN_LEVEL_LOW);

  // Settle staged net in Wasm:
  // load16le(gram, 4) = 256 + readBus (1 + 16 = 17) + (flag=false ? 100 : 0) = 273 (0x0111)
  // addr becomes 6, flag becomes true (1)
  assert.equal(settleFusedWasm(100), 0);
  assert.equal(i32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2], -1);
  assert.equal(i32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2], 3);
  assert.equal(i32[BRIDGE_HDR_FUSED_DISPATCHES_DELTA >>> 2], 2);
  const gramOffset = tLayout.memDataOffsets[0];
  assert.equal(u8[gramOffset + 4] | (u8[gramOffset + 5] << 8), 273);
  assert.equal(f64[tLayout.statesOffset >>> 3], 6);
  assert.equal(f64[(tLayout.statesOffset >>> 3) + 1], 1);
  assert.equal(i32[gramMetaI32], 4);
  assert.equal(i32[gramMetaI32 + 1], 6);
  assert.equal(i32[gramMetaI32 + 2], 1);
  assert.notEqual(i32[tLayout.stateDirtyOffset >>> 2] & 3, 0);

  // Blocked observer on `flag` (state 1, mask = 2) causes settleFusedWasm to return 2 and set NEED_PUBLISH
  i32[tLayout.stateBlockedOffset >>> 2] = 2;
  assert.equal(writePinWasm(0, 1, 1), 0);
  assert.equal(writePinWasm(0, 2, 1), 1);
  assert.equal(settleFusedWasm(150), 2);
  assert.notEqual(i32[BRIDGE_HDR_NEED_PUBLISH >>> 2], 0);
  i32[tLayout.stateBlockedOffset >>> 2] = 0;

  // Set addr out of bounds (32) and trigger another rising edge -> returns -1 with BRIDGE_ERR_RANGE_OOB
  f64[tLayout.statesOffset >>> 3] = 32;
  assert.equal(writePinWasm(0, 1, 1), 0);
  assert.equal(writePinWasm(0, 2, 1), 1);
  assert.equal(settleFusedWasm(200), -1);
  assert.equal(i32[BRIDGE_HDR_ERROR_CODE >>> 2], BRIDGE_ERR_RANGE_OOB);

  // Fractional offset -> BRIDGE_ERR_INVALID_INT
  i32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;
  f64[tLayout.statesOffset >>> 3] = 1.5;
  assert.equal(writePinWasm(0, 1, 1), 0);
  assert.equal(writePinWasm(0, 2, 1), 1);
  assert.equal(settleFusedWasm(300), -1);
  assert.equal(i32[BRIDGE_HDR_ERROR_CODE >>> 2], BRIDGE_ERR_INVALID_INT);

  // Disabled pin returns 2
  i32[pinBaseI32(1) + (PIN_OFF_ENABLED >>> 2)] = 0;
  assert.equal(writePinWasm(1, 2, 1), 2);
  assert.equal(i32[BRIDGE_HDR_ANY_DIRTY >>> 2], 1);
  assert.equal(i32[pinBaseI32(0) + (PIN_OFF_DIRTY >>> 2)] !== 0, true);
});

function runWasmBridgeLoopParity({ zeroDurSettle, dynamicZeroDur = false }) {
  // Loop MCU:
  // pc 0 -> 1: writeIntent('cs', low); writeIntent('wr', low); elapse 5
  // pc 1 -> 2: writeIntent('wr', high); elapse 5 OR redirect(2, 0) / elapse(0) (stages rising edge!)
  // pc 2 -> 0: writeIntent('cs', high); elapse 5
  const pcZeroOps = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 100 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'cs' },
      resistance: 0,
      result: 1,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'cs' }, value: 1 },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'wr' },
      resistance: 0,
      result: 2,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'wr' }, value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 5 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  const pcOneOps = dynamicZeroDur
    ? [
        {
          kind: 'constant',
          constant: { kind: 'number', value: 1 },
          result: 0,
          type: { kind: 'number' },
        },
        {
          kind: 'resistor',
          to: { kind: 'pin', name: 'wr' },
          resistance: 0,
          result: 1,
          type: { kind: 'intent' },
        },
        { kind: 'writeIntent', pin: { kind: 'pin', name: 'wr' }, value: 1 },
        // Dynamic 0 duration via runtime time difference (time - time === 0) so constant folding skips zeroDur.
        { kind: 'now', result: 2, type: { kind: 'number' } },
        {
          kind: 'binary',
          operator: 'subtract',
          left: 2,
          right: 2,
          result: 3,
          type: { kind: 'number' },
        },
        { kind: 'elapse', duration: 3 },
      ]
    : zeroDurSettle
      ? [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 1 },
            result: 0,
            type: { kind: 'number' },
          },
          {
            kind: 'resistor',
            to: { kind: 'pin', name: 'wr' },
            resistance: 0,
            result: 1,
            type: { kind: 'intent' },
          },
          { kind: 'writeIntent', pin: { kind: 'pin', name: 'wr' }, value: 1 },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 2 },
            result: 2,
            type: { kind: 'number' },
          },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 0 },
            result: 3,
            type: { kind: 'number' },
          },
          { kind: 'redirect', target: 2, delay: 3 },
        ]
      : [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 1 },
            result: 0,
            type: { kind: 'number' },
          },
          {
            kind: 'resistor',
            to: { kind: 'pin', name: 'wr' },
            resistance: 0,
            result: 1,
            type: { kind: 'intent' },
          },
          { kind: 'writeIntent', pin: { kind: 'pin', name: 'wr' }, value: 1 },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 5 },
            result: 2,
            type: { kind: 'number' },
          },
          { kind: 'elapse', duration: 2 },
        ];

  const pcTwoOps = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'cs' },
      resistance: 0,
      result: 1,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'cs' }, value: 1 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 5 },
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 2 },
  ];

  const { body, functions } = makeSimpleReactionIR();
  const compiledBridge = compileWasmBoardBridge({
    mcuPinCount: 3,
    extPinCount: 0,
    targets: [
      {
        stateNames: ['addr', 'flag'],
        stateKinds: ['number', 'bool'],
        constValues: new Map(),
        memoryNames: ['gram'],
        memoryLengths: [256],
        functions,
      },
    ],
    reactions: [
      {
        mcuPinIdx: 0,
        targetIdx: 0,
        body,
        pinSources: new Map([
          ['cs', { kind: 'mcuPin', mcuPinIdx: 1, side: 1 }],
          ['d0', { kind: 'const', levelCode: PIN_LEVEL_HIGH }],
          ['vdd', { kind: 'const', levelCode: PIN_LEVEL_HIGH }],
        ]),
      },
    ],
  });
  assert.ok(compiledBridge);

  const bridgeInstance = new globalThis.WebAssembly.Instance(compiledBridge.module, {});
  const bMem = bridgeInstance.exports.memory;
  const bI32 = new Int32Array(bMem.buffer);
  const bF64 = new Float64Array(bMem.buffer);
  const bU8 = new Uint8Array(bMem.buffer);
  const tLayout = compiledBridge.targets[0];

  const emptyIntent = Object.freeze([]);
  const lowSample = Object.freeze({ voltage: 0, level: 'low', status: 'valid' });
  const highSample = Object.freeze({ voltage: 3.3, level: 'high', status: 'valid' });

  function makeBoardSim(withBridge) {
    const periph = {
      addr: 0,
      flag: false,
      gram: new Uint8Array(256),
      reactPrev: 'high',
      switchedSolves: 0,
      fusedSyncDispatches: 0,
      fusedEdgeSkips: 0,
      jsPinWrites: 0,
      jsFusedSettles: 0,
      wrStaged: false,
      intentToSlot: new Map(),
    };
    const pins = [
      { sample: highSample, intent: emptyIntent }, // wr
      { sample: highSample, intent: emptyIntent }, // cs
      { sample: highSample, intent: emptyIntent }, // d0
    ];

    const runPeriphReactionJS = () => {
      if (pins[1].sample.level === 'low') {
        const view = new DataView(periph.gram.buffer);
        const cur = view.getUint16(periph.addr, true);
        const nextVal = cur + 17 + (periph.flag ? 100 : 0);
        view.setUint16(periph.addr, nextVal, true);
        periph.addr += 2;
        periph.flag = !periph.flag;
      }
    };

    const intentSlotFor = (val) => {
      if (val.length === 0) return 0;
      return val[0].resistance >= 50 ? 0 : 1; // R=100 -> low (slot 0), R=1 -> high (slot 1)
    };

    let activeBridge = false;
    let learnedHandles = [new Map(), new Map()];
    let knownLow = [-1, -1];
    let knownHigh = [-1, -1];
    let initialized = false;

    const wasmBridge = !withBridge
      ? undefined
      : {
          writePinWasm: bridgeInstance.exports.writePinWasm,
          settleFusedWasm: bridgeInstance.exports.settleFusedWasm,
          syncIn() {
            if (!initialized) {
              initialized = true;
              bI32[BRIDGE_HDR_MCU_PIN_COUNT >>> 2] = 3;
              bI32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
              bI32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;
              for (const p of [0, 1]) {
                const base = pinBaseI32(p);
                bI32[base + (PIN_OFF_ENABLED >>> 2)] = 1;
                bI32[base + (PIN_OFF_IS_FUSED >>> 2)] = p === 0 ? 1 : 0;
                bI32[base + (PIN_OFF_HANDLE0 >>> 2)] = -1;
                bI32[base + (PIN_OFF_HANDLE1 >>> 2)] = -1;
                bI32[base + (PIN_OFF_CUR_HANDLE >>> 2)] = -1;
                bI32[base + (PIN_OFF_CUR_SLOT >>> 2)] = 1;
                bI32[base + (PIN_OFF_CUR_LEVEL0 >>> 2)] = PIN_LEVEL_HIGH;
                bI32[base + (PIN_OFF_CUR_LEVEL1 >>> 2)] = PIN_LEVEL_HIGH;
                bI32[base + (PIN_OFF_REACT_PREV >>> 2)] =
                  periph.reactPrev === 'low' ? PIN_LEVEL_LOW : PIN_LEVEL_HIGH;
                bI32[base + (PIN_OFF_REACT_FN_IDX >>> 2)] = p === 0 ? 0 : -1;
                bI32[base + (PIN_OFF_META >>> 2)] = packPinMeta({
                  s0l0: PIN_LEVEL_LOW,
                  s0l1: PIN_LEVEL_LOW,
                  s1l0: PIN_LEVEL_HIGH,
                  s1l1: PIN_LEVEL_HIGH,
                  hasEdgeGuard: p === 0,
                  hasReqPrev: p === 0,
                  reqPrev: PIN_LEVEL_LOW,
                  hasReqCurr: p === 0,
                  reqCurr: PIN_LEVEL_HIGH,
                  reactEnabled: p === 0,
                });
              }
            } else {
              for (const p of [0, 1]) {
                const base = pinBaseI32(p);
                const slot = pins[p].intent === emptyIntent ? 1 : intentSlotFor(pins[p].intent);
                const knownH = learnedHandles[p].get(pins[p].intent) ?? -1;
                bI32[base + (PIN_OFF_CUR_HANDLE >>> 2)] = knownH;
                bI32[base + (PIN_OFF_CUR_SLOT >>> 2)] = slot;
                const lvl = slot === 0 ? PIN_LEVEL_LOW : PIN_LEVEL_HIGH;
                bI32[base + (PIN_OFF_CUR_LEVEL0 >>> 2)] = lvl;
                bI32[base + (PIN_OFF_CUR_LEVEL1 >>> 2)] = lvl;
                if (p === 0) {
                  bI32[base + (PIN_OFF_REACT_PREV >>> 2)] =
                    periph.reactPrev === 'low' ? PIN_LEVEL_LOW : PIN_LEVEL_HIGH;
                }
              }
            }
            bF64[tLayout.statesOffset >>> 3] = periph.addr;
            bF64[(tLayout.statesOffset >>> 3) + 1] = periph.flag ? 1 : 0;
            bI32[tLayout.stateDirtyOffset >>> 2] = 0;
            bU8.set(periph.gram, tLayout.memDataOffsets[0]);
            const gm = tLayout.memMetaOffset >>> 2;
            bI32[gm] = 256;
            bI32[gm + 1] = 0;
            bI32[gm + 2] = 0;
            activeBridge = !periph.wrStaged;
            return activeBridge;
          },
          flushOut() {
            if (!initialized || bI32[BRIDGE_HDR_ANY_DIRTY >>> 2] === 0) return;
            bI32[BRIDGE_HDR_ANY_DIRTY >>> 2] = 0;
            periph.switchedSolves += bI32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2];
            periph.fusedSyncDispatches += bI32[BRIDGE_HDR_FUSED_DISPATCHES_DELTA >>> 2];
            periph.fusedEdgeSkips += bI32[BRIDGE_HDR_FUSED_SKIPS_DELTA >>> 2];
            bI32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2] = 0;
            bI32[BRIDGE_HDR_FUSED_DISPATCHES_DELTA >>> 2] = 0;
            bI32[BRIDGE_HDR_FUSED_SKIPS_DELTA >>> 2] = 0;
            bI32[BRIDGE_HDR_VERSION_EPOCH_DELTA >>> 2] = 0;
            for (const p of [0, 1]) {
              const base = pinBaseI32(p);
              const dirty = bI32[base + (PIN_OFF_DIRTY >>> 2)];
              if (dirty !== 0) {
                bI32[base + (PIN_OFF_DIRTY >>> 2)] = 0;
                const h = bI32[base + (PIN_OFF_CUR_HANDLE >>> 2)];
                for (const [intentObj, hh] of learnedHandles[p]) {
                  if (hh === h) pins[p].intent = intentObj;
                }
                const s = bI32[base + (PIN_OFF_CUR_SLOT >>> 2)] === 0 ? lowSample : highSample;
                pins[p].sample = s;
                if (p === 0 && (dirty & 4) !== 0) {
                  periph.reactPrev =
                    bI32[base + (PIN_OFF_REACT_PREV >>> 2)] === PIN_LEVEL_LOW ? 'low' : 'high';
                }
              }
            }
            const staged = bI32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2];
            if (staged === 0) {
              bI32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
              periph.wrStaged = true;
              frame.fusedPending = true;
            }
            if ((bI32[tLayout.stateDirtyOffset >>> 2] & 3) !== 0) {
              bI32[tLayout.stateDirtyOffset >>> 2] = 0;
              periph.addr = bF64[tLayout.statesOffset >>> 3];
              periph.flag = bF64[(tLayout.statesOffset >>> 3) + 1] !== 0;
            }
            const gm = tLayout.memMetaOffset >>> 2;
            const dMin = bI32[gm];
            const dMax = bI32[gm + 1];
            if (dMax > dMin) {
              periph.gram.set(
                bU8.subarray(tLayout.memDataOffsets[0] + dMin, tLayout.memDataOffsets[0] + dMax),
                dMin,
              );
              bI32[gm] = 256;
              bI32[gm + 1] = 0;
              bI32[gm + 2] = 0;
            }
          },
          learnPinHandle(pinIdx, handle, intentObj) {
            if (pinIdx !== 0 && pinIdx !== 1) return;
            learnedHandles[pinIdx].set(intentObj, handle);
            const slot = intentSlotFor(intentObj);
            const base = pinBaseI32(pinIdx);
            if (slot === 0 && knownLow[pinIdx] < 0) {
              knownLow[pinIdx] = handle;
              bI32[base + (PIN_OFF_HANDLE0 >>> 2)] = handle;
            } else if (slot === 1 && knownHigh[pinIdx] < 0) {
              knownHigh[pinIdx] = handle;
              bI32[base + (PIN_OFF_HANDLE1 >>> 2)] = handle;
            }
          },
          takePendingError() {
            const code = bI32[BRIDGE_HDR_ERROR_CODE >>> 2];
            bI32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;
            return code !== 0
              ? { hasError: true, error: new RangeError(`code ${code}`) }
              : { hasError: false, error: undefined };
          },
        };

    const cache = compileDirectJit.createCache();
    const session = compileDirectJit.createSession(
      {
        states: new Map([['pc', 0]]),
        memories: new Map([['code', 0]]),
        pins: new Map([
          ['wr', 0],
          ['cs', 1],
          ['d0', 2],
        ]),
        pc: { name: 'pc', index: 0 },
        host: true,
        split: true,
        wasmShards: withBridge,
        ...(wasmBridge ? { wasmBridge } : {}),
      },
      cache,
    );
    session.add([
      { pc: 0, nextPc: 1, body: { operations: pcZeroOps } },
      { pc: 1, nextPc: 2, body: { operations: pcOneOps } },
      { pc: 2, nextPc: 0, body: { operations: pcTwoOps } },
    ]);

    const code = new Uint8Array(64);
    const frame = {
      states: [0],
      memories: [code],
      memoryViews: [new DataView(code.buffer)],
      pins,
      resistors: [],
      locals: new Array(Math.max(8, session.localCount)),
      stateDirty: new Int32Array(1),
      memoryDirty: new Int32Array(1),
      blockedStates: new Int32Array(1),
      blockedMemories: new Int32Array(1),
      time: 0,
      due: 0,
      resume: 0,
      stopAfterInstruction: false,
      publishPending: false,
      fusedPending: false,
      customWriteIntent: false,
      host: {
        resistor: (_pin, resistance) => Object.freeze([{ resistance }]),
        intent: () => {},
        assert: () => {},
        store: () => {},
      },
      writePinIntent(pinIndex, value) {
        periph.jsPinWrites++;
        pins[pinIndex].intent = value;
        const slot = intentSlotFor(value);
        const sample = slot === 0 ? lowSample : highSample;
        if (pinIndex === 1) {
          pins[1].sample = sample;
          periph.switchedSolves++;
          return;
        }
        if (pinIndex === 0) {
          const prev = periph.reactPrev;
          if (prev === 'low' && sample.level === 'high') {
            periph.wrStaged = true;
            frame.fusedPending = true;
            return;
          }
          pins[0].sample = sample;
          periph.switchedSolves++;
          if (prev !== sample.level) {
            periph.reactPrev = sample.level;
            periph.fusedSyncDispatches++;
            periph.fusedEdgeSkips++;
          }
        }
      },
      settleFused() {
        frame.fusedPending = false;
        if (!periph.wrStaged) return true;
        periph.wrStaged = false;
        periph.jsFusedSettles++;
        pins[0].sample = highSample;
        periph.switchedSolves++;
        periph.reactPrev = 'high';
        periph.fusedSyncDispatches++;
        runPeriphReactionJS();
        return true;
      },
      publishCheckpoint() {
        frame.publishPending = false;
        return true;
      },
      finishCheckpoint(deadline) {
        return frame.time < deadline;
      },
    };

    return { session, frame, periph };
  }

  const deadline = zeroDurSettle || dynamicZeroDur ? 500 : 750;
  const ref = makeBoardSim(false);
  assert.equal(ref.session.run(ref.frame, deadline), 'deadline');
  if (ref.frame.fusedPending) ref.frame.settleFused(ref.frame.time);

  // Test with deadline interrupting right on a staged rising edge and then completing in Wasm!
  const wasm = makeBoardSim(true);
  assert.equal(wasm.session.run(wasm.frame, 25), 'deadline');
  if (wasm.frame.fusedPending) wasm.frame.settleFused(wasm.frame.time);
  assert.equal(wasm.session.run(wasm.frame, deadline), 'deadline');
  if (wasm.frame.fusedPending) wasm.frame.settleFused(wasm.frame.time);

  assert.equal(wasm.periph.addr, 100);
  assert.equal(wasm.periph.addr, ref.periph.addr);
  assert.equal(wasm.periph.flag, ref.periph.flag);
  assert.deepEqual(wasm.periph.gram, ref.periph.gram);
  assert.equal(wasm.periph.switchedSolves, ref.periph.switchedSolves);
  assert.equal(wasm.periph.fusedSyncDispatches, ref.periph.fusedSyncDispatches);
  assert.equal(wasm.periph.fusedEdgeSkips, ref.periph.fusedEdgeSkips);
  // 50 iterations = 200 writes total; only the first 4 writes learn handles (2 pins * 2 states)
  assert.ok(
    wasm.periph.jsPinWrites <= 4,
    `expected <=4 JS pin writes, got ${wasm.periph.jsPinWrites}`,
  );
  assert.ok(
    wasm.periph.jsFusedSettles <= 2,
    `expected <=2 JS fused settles, got ${wasm.periph.jsFusedSettles}`,
  );
}

test('wasmShards + WasmSwitchedBridge executes loop with 0 JS pin/settle calls after handle learning and matches JS parity', () => {
  runWasmBridgeLoopParity({ zeroDurSettle: false });
});

test('wasmShards: static zeroDur redirect and dynamic 0-delay elapse settle fused edges via settleFusedWasm (#446-B)', () => {
  runWasmBridgeLoopParity({ zeroDurSettle: true });
  runWasmBridgeLoopParity({ zeroDurSettle: false, dynamicZeroDur: true });
});

test('wasm bridge ReactionWasmEmitter native i32 ops, pure-arm OP_SELECT, and store validation', () => {
  const high = { kind: 'enum', name: 'Logic', member: 'high' };
  const numT = { kind: 'number' };
  const boolT = { kind: 'bool' };

  // Build reaction:
  // a0 = select(d0.level === high, 0x100, 0)
  // a1 = select(vdd.level === high, 0x05, 0)
  // combined = a0 | a1
  // shifted = (combined << 4) | ((load16be(gram, 0) & 0xff00) >>> 8)
  // if (shifted >= 0x1000 && ~shifted < 0) store16be(gram, 2, shifted)
  // Also tests negative i32_s offset = (idx | 0) -> BRIDGE_ERR_RANGE_OOB and fractional f64 value -> BRIDGE_ERR_INVALID_INT
  const reactOps = [
    { kind: 'readSample', pin: { kind: 'pin', name: 'd0' }, result: 0, type: { kind: 'sample' } },
    { kind: 'field', value: 0, field: 'level', result: 1, type: { kind: 'enum', name: 'Logic' } },
    { kind: 'constant', constant: high, result: 2, type: { kind: 'enum', name: 'Logic' } },
    { kind: 'binary', operator: 'equal', left: 1, right: 2, result: 3, type: boolT },
    {
      kind: 'select',
      condition: 3,
      result: 4,
      type: numT,
      yes: {
        type: numT,
        body: {
          operations: [
            { kind: 'constant', constant: { kind: 'number', value: 0x100 }, result: 5, type: numT },
            { kind: 'yield', value: 5 },
          ],
        },
      },
      no: {
        type: numT,
        body: {
          operations: [
            { kind: 'constant', constant: { kind: 'number', value: 0 }, result: 6, type: numT },
            { kind: 'yield', value: 6 },
          ],
        },
      },
    },
    { kind: 'readSample', pin: { kind: 'pin', name: 'vdd' }, result: 7, type: { kind: 'sample' } },
    { kind: 'field', value: 7, field: 'level', result: 8, type: { kind: 'enum', name: 'Logic' } },
    { kind: 'binary', operator: 'equal', left: 8, right: 2, result: 9, type: boolT },
    {
      kind: 'select',
      condition: 9,
      result: 10,
      type: numT,
      yes: {
        type: numT,
        body: {
          operations: [
            { kind: 'constant', constant: { kind: 'number', value: 0x05 }, result: 11, type: numT },
            { kind: 'yield', value: 11 },
          ],
        },
      },
      no: {
        type: numT,
        body: {
          operations: [
            { kind: 'constant', constant: { kind: 'number', value: 0 }, result: 12, type: numT },
            { kind: 'yield', value: 12 },
          ],
        },
      },
    },
    { kind: 'binary', operator: 'bitOr', left: 4, right: 10, result: 13, type: numT },
    { kind: 'constant', constant: { kind: 'number', value: 4 }, result: 14, type: numT },
    { kind: 'binary', operator: 'shiftLeft', left: 13, right: 14, result: 15, type: numT },
    { kind: 'constant', constant: { kind: 'number', value: 0 }, result: 16, type: numT },
    {
      kind: 'load16be',
      memory: { kind: 'memory', name: 'gram' },
      offset: 16,
      result: 17,
      type: numT,
    },
    { kind: 'constant', constant: { kind: 'number', value: 0xff00 }, result: 18, type: numT },
    { kind: 'binary', operator: 'bitAnd', left: 17, right: 18, result: 19, type: numT },
    { kind: 'constant', constant: { kind: 'number', value: 8 }, result: 20, type: numT },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 19,
      right: 20,
      result: 21,
      type: numT,
    },
    { kind: 'binary', operator: 'bitOr', left: 15, right: 21, result: 22, type: numT },
    { kind: 'unary', operator: 'bitNot', value: 22, result: 23, type: numT },
    { kind: 'binary', operator: 'lessThan', left: 23, right: 6, result: 24, type: boolT },
    { kind: 'constant', constant: { kind: 'number', value: 0x1000 }, result: 25, type: numT },
    {
      kind: 'binary',
      operator: 'greaterThanOrEqual',
      left: 22,
      right: 25,
      result: 26,
      type: boolT,
    },
    {
      kind: 'if',
      condition: 26,
      yes: {
        operations: [
          {
            kind: 'if',
            condition: 24,
            yes: { operations: [{ kind: 'write', name: 'out', value: 22 }] },
          },
        ],
      },
    },
    // Write to gram[offState | 0] with fracState (tests i32_s negative offset OOB + non-int value validation)
    { kind: 'read', resource: 'state', name: 'offState', result: 27, type: numT },
    { kind: 'binary', operator: 'bitOr', left: 27, right: 6, result: 28, type: numT },
    { kind: 'read', resource: 'state', name: 'fracState', result: 29, type: numT },
    {
      kind: 'store8',
      memory: { kind: 'memory', name: 'gram' },
      offset: 28,
      value: 29,
    },
    { kind: 'constant', constant: { kind: 'number', value: 2 }, result: 30, type: numT },
    { kind: 'store16be', memory: { kind: 'memory', name: 'gram' }, offset: 30, value: 22 },
  ];

  const pinSources = new Map([
    ['d0', { kind: 'mcuPin', mcuPinIdx: 1, side: 1 }],
    ['vdd', { kind: 'const', levelCode: PIN_LEVEL_HIGH }],
  ]);

  const compiled = compileWasmBoardBridge({
    mcuPinCount: 2,
    extPinCount: 0,
    targets: [
      {
        stateNames: ['out', 'offState', 'fracState'],
        stateKinds: ['number', 'number', 'number'],
        constValues: new Map(),
        memoryNames: ['gram'],
        memoryLengths: [32],
        functions: new Map(),
      },
    ],
    reactions: [
      {
        mcuPinIdx: 0,
        targetIdx: 0,
        body: { operations: reactOps },
        pinSources,
      },
    ],
  });
  assert.ok(compiled !== undefined);
  assert.deepEqual(compiled.compiledReactionIndices, [0]);

  const inst = new globalThis.WebAssembly.Instance(compiled.module, {});
  const { memory, writePinWasm, settleFusedWasm } = inst.exports;
  const i32 = new Int32Array(memory.buffer);
  const f64 = new Float64Array(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);
  const tLayout = compiled.targets[0];

  i32[BRIDGE_HDR_MCU_PIN_COUNT >>> 2] = 2;
  i32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
  i32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;
  i32[tLayout.memMetaOffset >>> 2] = 32;

  // pin 0: fused rising-edge trigger (slot 0 low, slot 1 high), pin 1 (d0): plain net
  const b0 = pinBaseI32(0);
  i32[b0 + (PIN_OFF_ENABLED >>> 2)] = 1;
  i32[b0 + (PIN_OFF_IS_FUSED >>> 2)] = 1;
  i32[b0 + (PIN_OFF_HANDLE0 >>> 2)] = 1;
  i32[b0 + (PIN_OFF_HANDLE1 >>> 2)] = 2;
  i32[b0 + (PIN_OFF_CUR_SLOT >>> 2)] = 0;
  i32[b0 + (PIN_OFF_CUR_HANDLE >>> 2)] = 1;
  i32[b0 + (PIN_OFF_REACT_PREV >>> 2)] = PIN_LEVEL_LOW;
  i32[b0 + (PIN_OFF_REACT_FN_IDX >>> 2)] = 0;
  i32[b0 + (PIN_OFF_META >>> 2)] = packPinMeta({
    s0l0: PIN_LEVEL_LOW,
    s0l1: PIN_LEVEL_LOW,
    s1l0: PIN_LEVEL_HIGH,
    s1l1: PIN_LEVEL_HIGH,
    hasEdgeGuard: true,
    hasReqPrev: true,
    reqPrev: PIN_LEVEL_LOW,
    hasReqCurr: true,
    reqCurr: PIN_LEVEL_HIGH,
    reactEnabled: true,
  });

  const b1 = pinBaseI32(1);
  i32[b1 + (PIN_OFF_ENABLED >>> 2)] = 1;
  i32[b1 + (PIN_OFF_HANDLE0 >>> 2)] = 10;
  i32[b1 + (PIN_OFF_HANDLE1 >>> 2)] = 20;
  i32[b1 + (PIN_OFF_CUR_SLOT >>> 2)] = 0;
  i32[b1 + (PIN_OFF_CUR_HANDLE >>> 2)] = 10;
  i32[b1 + (PIN_OFF_CUR_LEVEL0 >>> 2)] = PIN_LEVEL_LOW;
  i32[b1 + (PIN_OFF_CUR_LEVEL1 >>> 2)] = PIN_LEVEL_LOW;
  i32[b1 + (PIN_OFF_META >>> 2)] = packPinMeta({
    s0l0: PIN_LEVEL_LOW,
    s0l1: PIN_LEVEL_LOW,
    s1l0: PIN_LEVEL_HIGH,
    s1l1: PIN_LEVEL_HIGH,
    reactPinInNet: 0,
  });

  const gramOff = tLayout.memDataOffsets[0];
  u8[gramOff + 0] = 0xab; // big-endian upper byte = 0xab
  u8[gramOff + 1] = 0xcd;
  const stF64 = tLayout.statesOffset >>> 3;
  f64[stF64 + 1] = 4; // offState = 4
  f64[stF64 + 2] = 0x7e; // fracState = 0x7e

  assert.equal(writePinWasm(1, 20, 1), 0); // d0 -> HIGH
  assert.equal(writePinWasm(0, 2, 1), 1); // wr -> HIGH (stages edge)
  assert.equal(settleFusedWasm(100), 0); // runs reaction
  assert.equal(i32[BRIDGE_HDR_ERROR_CODE >>> 2], BRIDGE_ERR_NONE);
  // shifted = ((0x100 | 0x05) << 4) | 0xab = 0x1050 | 0xab = 0x10fb
  assert.equal(f64[stF64 + 0], 0x10fb);
  assert.equal(u8[gramOff + 4], 0x7e);
  assert.equal(u8[gramOff + 2], 0x10);
  assert.equal(u8[gramOff + 3], 0xfb);

  // Negative i32_s offset (offState = -1 -> off = -1) must report BRIDGE_ERR_RANGE_OOB
  f64[stF64 + 1] = -1;
  assert.equal(writePinWasm(0, 1, 1), 0);
  assert.equal(writePinWasm(0, 2, 1), 1);
  assert.equal(settleFusedWasm(200), -1);
  assert.equal(i32[BRIDGE_HDR_ERROR_CODE >>> 2], BRIDGE_ERR_RANGE_OOB);

  // Fractional f64 value (fracState = 1.5) with valid offset must still report BRIDGE_ERR_INVALID_INT
  i32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;
  f64[stF64 + 1] = 4;
  f64[stF64 + 2] = 1.5;
  assert.equal(writePinWasm(0, 1, 1), 0);
  assert.equal(writePinWasm(0, 2, 1), 1);
  assert.equal(settleFusedWasm(300), -1);
  assert.equal(i32[BRIDGE_HDR_ERROR_CODE >>> 2], BRIDGE_ERR_INVALID_INT);
});

test('wasm bridge folds pure derived records and single-pin capture reads for serial SPI/I2C reactions', () => {
  const b = createDeviceBuilder({ name: 'SerialScreen' });
  const BusRec = b.record({
    name: 'BusRec',
    fields: {
      active: types.bool,
      bit: types.number,
    },
  });
  b.pin({ name: 'sclk', low: 0.8, high: 2.0 });
  b.pin({ name: 'mosi', low: 0.8, high: 2.0 });
  b.pin({ name: 'cs', low: 0.8, high: 2.0 });
  b.state({ name: 'shift', type: types.number, initial: 0 });
  b.state({ name: 'bitCount', type: types.number, initial: 0 });
  b.state({ name: 'byteCount', type: types.number, initial: 0 });
  b.memory({ name: 'gram', length: 32 });

  b.derived({ name: 'busSnap', type: BusRec }, (d) => {
    const csLow = d.equal(
      types.logic,
      d.field(d.readSample('cs'), 'level'),
      types.logic.members.low,
    );
    const bitNum = d.select(
      types.number,
      d.equal(types.logic, d.field(d.readSample('mosi'), 'level'), types.logic.members.high),
      (t) => t.constant(types.number, 1),
      (f) => f.constant(types.number, 0),
    );
    d.returnValue(d.record(BusRec, { active: csLow, bit: bitNum }));
  });

  b.reaction(
    {
      name: 'onSclk',
      sourcePath: ['sclk', 'sample', 'level'],
      sourceType: types.logic,
      previous: 'prev',
      current: 'curr',
      captures: [
        { name: 'capMosi', type: types.logic },
        { name: 'capCsSample', type: types.sample },
      ],
    },
    {
      capMosi: (v) => v.returnValue(v.field(v.readSample('mosi'), 'level')),
      capCsSample: (v) => v.returnValue(v.readSample('cs')),
    },
    (body, { previous, current, captures }) => {
      body.if(
        body.and(body.equal(types.logic, previous, types.logic.members.low), (r) =>
          r.equal(types.logic, current, types.logic.members.high),
        ),
        (rising) => {
          const snap = rising.readDerived('busSnap', BusRec);
          const csOk = rising.and(rising.field(snap, 'active'), (r) =>
            r.equal(types.logic, r.field(captures.capCsSample, 'level'), types.logic.members.low),
          );
          rising.if(csOk, (active) => {
            const capBit = active.select(
              types.number,
              active.equal(types.logic, captures.capMosi, types.logic.members.high),
              (t) => t.constant(types.number, 1),
              (f) => f.constant(types.number, 0),
            );
            // Both derived record field and capture agree on bit value
            const bit = active.bitOr(active.field(snap, 'bit'), capBit);
            const nextShift = active.bitAnd(
              active.bitOr(
                active.shiftLeft(
                  active.readState('shift', types.number),
                  active.constant(types.number, 1),
                ),
                bit,
              ),
              active.constant(types.number, 0xff),
            );
            const nextBits = active.add(
              active.readState('bitCount', types.number),
              active.constant(types.number, 1),
            );
            active.if(
              active.equal(types.number, nextBits, active.constant(types.number, 8)),
              (full) => {
                const idx = full.readState('byteCount', types.number);
                full.store8('gram', idx, nextShift);
                full.writeState('byteCount', full.add(idx, full.constant(types.number, 1)));
                full.writeState('bitCount', full.constant(types.number, 0));
                full.writeState('shift', full.constant(types.number, 0));
              },
              (more) => {
                more.writeState('shift', nextShift);
                more.writeState('bitCount', nextBits);
              },
            );
          });
        },
      );
    },
  );

  const model = b.finish();
  const reactionDecl = model.declarations.find((d) => d.kind === 'reaction');
  const derivedMap = new Map(
    model.declarations.filter((d) => d.kind === 'derived').map((d) => [d.name, d]),
  );

  const bridge = compileWasmBoardBridge({
    mcuPinCount: 3, // 0=sclk, 1=mosi, 2=cs
    extPinCount: 0,
    targets: [
      {
        stateNames: ['shift', 'bitCount', 'byteCount'],
        stateKinds: ['number', 'number', 'number'],
        constValues: new Map(),
        memoryNames: ['gram'],
        memoryLengths: [32],
        functions: new Map(),
        derived: derivedMap,
      },
    ],
    reactions: [
      {
        mcuPinIdx: 0,
        targetIdx: 0,
        body: reactionDecl.body,
        captures: reactionDecl.captures.map((c) => c.value),
        pinSources: new Map([
          ['mosi', { kind: 'mcuPin', mcuPinIdx: 1, side: 1 }],
          ['cs', { kind: 'mcuPin', mcuPinIdx: 2, side: 1 }],
        ]),
      },
    ],
  });

  assert.ok(
    bridge,
    'reaction with derived record and pin captures must compile into WasmSwitchedBridge',
  );
  assert.deepEqual(bridge.compiledReactionIndices, [0]);

  const instance = new globalThis.WebAssembly.Instance(bridge.module, {});
  const mem = instance.exports.memory;
  const i32 = new Int32Array(mem.buffer);
  const f64 = new Float64Array(mem.buffer);
  const u8 = new Uint8Array(mem.buffer);
  const writePinWasm = instance.exports.writePinWasm;
  const settleFusedWasm = instance.exports.settleFusedWasm;

  i32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
  i32[BRIDGE_HDR_MCU_PIN_COUNT >>> 2] = 3;

  // Configure pins: 0=sclk (fused rising), 1=mosi (plain), 2=cs (plain)
  for (const p of [1, 2]) {
    const base = pinBaseI32(p);
    i32[base + (PIN_OFF_ENABLED >>> 2)] = 1;
    i32[base + (PIN_OFF_IS_FUSED >>> 2)] = 0;
    i32[base + (PIN_OFF_HANDLE0 >>> 2)] = 1;
    i32[base + (PIN_OFF_HANDLE1 >>> 2)] = 2;
    i32[base + (PIN_OFF_CUR_HANDLE >>> 2)] = 1;
    i32[base + (PIN_OFF_CUR_SLOT >>> 2)] = 0;
    i32[base + (PIN_OFF_CUR_LEVEL0 >>> 2)] = PIN_LEVEL_LOW;
    i32[base + (PIN_OFF_CUR_LEVEL1 >>> 2)] = PIN_LEVEL_LOW;
    i32[base + (PIN_OFF_META >>> 2)] = packPinMeta({
      s0l0: PIN_LEVEL_LOW,
      s0l1: PIN_LEVEL_LOW,
      s1l0: PIN_LEVEL_HIGH,
      s1l1: PIN_LEVEL_HIGH,
    });
  }
  {
    const base = pinBaseI32(0);
    i32[base + (PIN_OFF_ENABLED >>> 2)] = 1;
    i32[base + (PIN_OFF_IS_FUSED >>> 2)] = 1;
    i32[base + (PIN_OFF_HANDLE0 >>> 2)] = 1;
    i32[base + (PIN_OFF_HANDLE1 >>> 2)] = 2;
    i32[base + (PIN_OFF_CUR_HANDLE >>> 2)] = 1;
    i32[base + (PIN_OFF_CUR_SLOT >>> 2)] = 0;
    i32[base + (PIN_OFF_CUR_LEVEL0 >>> 2)] = PIN_LEVEL_LOW;
    i32[base + (PIN_OFF_CUR_LEVEL1 >>> 2)] = PIN_LEVEL_LOW;
    i32[base + (PIN_OFF_REACT_PREV >>> 2)] = PIN_LEVEL_LOW;
    i32[base + (PIN_OFF_REACT_FN_IDX >>> 2)] = 0;
    i32[base + (PIN_OFF_META >>> 2)] = packPinMeta({
      s0l0: PIN_LEVEL_LOW,
      s0l1: PIN_LEVEL_LOW,
      s1l0: PIN_LEVEL_HIGH,
      s1l1: PIN_LEVEL_HIGH,
      reactPinInNet: 1,
      hasEdgeGuard: true,
      hasReqPrev: true,
      reqPrev: PIN_LEVEL_LOW,
      hasReqCurr: true,
      reqCurr: PIN_LEVEL_HIGH,
      reactEnabled: true,
    });
  }

  const tLayout = bridge.targets[0];
  const gramMetaI32 = tLayout.memMetaOffset >>> 2;
  i32[gramMetaI32] = 32;
  i32[gramMetaI32 + 1] = 0;
  i32[gramMetaI32 + 2] = 0;

  // Shift out 3 bytes MSB-first: 0xA5, 0x3C, 0xF1 with CS low (handle 1)
  const expectedBytes = [0xa5, 0x3c, 0xf1];
  let ts = 100;
  for (const byte of expectedBytes) {
    for (let bit = 7; bit >= 0; bit--) {
      const lvlHandle = ((byte >>> bit) & 1) !== 0 ? 2 : 1;
      assert.equal(writePinWasm(1, lvlHandle, 1), 0); // MOSI
      assert.equal(writePinWasm(0, 2, 1), 1); // SCLK rising -> staged
      assert.equal(settleFusedWasm(ts), 0); // settle in Wasm
      ts += 10;
      assert.equal(writePinWasm(0, 1, 1), 0); // SCLK falling -> skipped by edgeGuard
      ts += 10;
    }
  }

  assert.equal(i32[BRIDGE_HDR_ERROR_CODE >>> 2], BRIDGE_ERR_NONE);
  assert.equal(f64[(tLayout.statesOffset >>> 3) + 2], 3); // byteCount === 3
  assert.equal(u8[tLayout.memDataOffsets[0] + 0], 0xa5);
  assert.equal(u8[tLayout.memDataOffsets[0] + 1], 0x3c);
  assert.equal(u8[tLayout.memDataOffsets[0] + 2], 0xf1);
});
