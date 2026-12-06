/* global AbortController */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlaygroundDeviceData } from '../src/device-data.ts';

function memoryStorage() {
  const entries = new Map();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
  };
}

function provider(overrides = {}) {
  return createPlaygroundDeviceData({
    initial: { 'U4_EEPROM.bin': Uint8Array.of(1, 2, 3) },
    choose: async (paths) => paths[0],
    storage: memoryStorage(),
    ...overrides,
  });
}

test('reads and writes device-data files as independent copies', async () => {
  const store = provider();
  const first = await store.read('U4_EEPROM.bin');
  assert.deepEqual([...first], [1, 2, 3]);
  first[0] = 9;
  assert.deepEqual([...(await store.read('U4_EEPROM.bin'))], [1, 2, 3]);

  await store.write('U4_EEPROM.bin', Uint8Array.of(4, 5, 6));
  assert.deepEqual([...(await store.read('U4_EEPROM.bin'))], [4, 5, 6]);
  await assert.rejects(store.read('missing.bin'), /device-data\/不存在/);
});

test('persists files across providers and imports under a unique path', async () => {
  const storage = memoryStorage();
  const first = provider({ storage });
  assert.equal(
    await first.import({
      name: 'U4_EEPROM.bin',
      bytes: Uint8Array.of(7),
      signal: new AbortController().signal,
    }),
    'U4_EEPROM-2.bin',
  );
  await first.write('U4_EEPROM.bin', Uint8Array.of(8));

  const second = provider({ storage });
  assert.deepEqual([...(await second.read('U4_EEPROM.bin'))], [8]);
  assert.deepEqual([...(await second.read('U4_EEPROM-2.bin'))], [7]);
});

test('selects only an existing path and returns the normalized import path', async () => {
  const chosen = [];
  const store = provider({
    choose: async (paths) => {
      chosen.push(...paths);
      return 'U4_EEPROM.bin';
    },
  });
  assert.equal(await store.select({ signal: new AbortController().signal }), 'U4_EEPROM.bin');
  assert.deepEqual(chosen, ['U4_EEPROM.bin']);

  assert.equal(
    await store.import({
      name: 'folder\\nested\\image.bin',
      bytes: Uint8Array.of(2),
      signal: new AbortController().signal,
    }),
    'image.bin',
  );
});
