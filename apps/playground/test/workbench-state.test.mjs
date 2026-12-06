import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stateSeeds } from '../scripts/workbench-state.mjs';

/**
 * 状态种子推导：
 *
 * - 只认声明了 `maxBytes` 的 `binary` 属性；`disk` 属性交给 `device-data/` 宿主，不生成种子。
 * - 属性、无参 binary 方法、binary 事件都唯一时才配对成种子。
 * - 任一维度过剩或缺失都放弃种子，避免把映像写到错误的属性上。
 */

function manifest({ properties = {}, methods = {}, events = {} }) {
  return {
    publisher: 'example',
    name: 'device',
    properties,
    model: { entry: 'model.js', methods, events },
  };
}

const binaryMethod = { params: { type: 'null' }, returns: { type: 'binary' } };
const binaryEvent = { type: 'binary' };

test('pairs the single binary property with the single binary method and event', () => {
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: { image: { type: 'binary', maxBytes: 256 } },
        methods: { readImage: binaryMethod },
        events: { onDidImageChange: binaryEvent },
      }),
    ),
    [{ property: 'image', byteLength: 256, method: 'readImage', event: 'onDidImageChange' }],
  );
});

test('ignores disk properties: their persistence belongs to the device-data host', () => {
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: {
          eeprom: { type: 'disk', access: 'read-write', maxBytes: 256, default: null },
        },
        methods: { getEeprom: binaryMethod },
        events: { onDidEepromChange: binaryEvent },
      }),
    ),
    [],
  );
});

test('requires an explicit length on the binary property', () => {
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: { image: { type: 'binary' } },
        methods: { readImage: binaryMethod },
        events: { onDidImageChange: binaryEvent },
      }),
    ),
    [],
  );
});

test('skips seeds when several binary properties make the pairing ambiguous', () => {
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: {
          first: { type: 'binary', maxBytes: 16 },
          second: { type: 'binary', maxBytes: 32 },
        },
        methods: { readImage: binaryMethod },
        events: { onDidImageChange: binaryEvent },
      }),
    ),
    [],
  );
});

test('skips seeds when the method signature or event payload is not binary', () => {
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: { image: { type: 'binary', maxBytes: 16 } },
        methods: { readImage: { params: { type: 'string' }, returns: { type: 'binary' } } },
        events: { onDidImageChange: binaryEvent },
      }),
    ),
    [],
  );
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: { image: { type: 'binary', maxBytes: 16 } },
        methods: { readImage: binaryMethod },
        events: { onDidImageChange: { type: 'string' } },
      }),
    ),
    [],
  );
});

test('skips seeds when several candidate methods match', () => {
  assert.deepEqual(
    stateSeeds(
      manifest({
        properties: { image: { type: 'binary', maxBytes: 16 } },
        methods: { readImage: binaryMethod, readBackup: binaryMethod },
        events: { onDidImageChange: binaryEvent },
      }),
    ),
    [],
  );
});
