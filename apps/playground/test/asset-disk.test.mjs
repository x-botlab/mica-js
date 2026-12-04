import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWritableAssetHandle } from '../src/asset-disk.ts';

/**
 * `disk` 属性持久化句柄：
 *
 * - `close()` 之后才把字节写回资产与持久化存储；
 * - `abort()` 丢弃本次改动；
 * - 只接受二进制资产与 `Uint8Array`，关流后再写必须报错。
 */

function asset(overrides = {}) {
  return { name: 'U4_EEPROM.bin', kind: 'binary', data: new Uint8Array([1, 2, 3]), ...overrides };
}

test('persists written bytes when the writable stream closes', async () => {
  const target = asset();
  const saved = [];
  const stream = await createWritableAssetHandle(target, (bytes) =>
    saved.push(bytes),
  ).createWritable();
  await stream.write(Uint8Array.of(9, 8, 7, 6));
  await stream.close();

  assert.deepEqual(Array.from(target.data), [9, 8, 7, 6]);
  assert.equal(saved.length, 1);
  assert.deepEqual(Array.from(saved[0]), [9, 8, 7, 6]);
});

test('drops the pending bytes when the stream aborts', async () => {
  const target = asset();
  const saved = [];
  const stream = await createWritableAssetHandle(target, (bytes) =>
    saved.push(bytes),
  ).createWritable();
  await stream.write(Uint8Array.of(9));
  await stream.abort();

  assert.deepEqual(Array.from(target.data), [1, 2, 3]);
  assert.deepEqual(saved, []);
});

test('closing without a write keeps the current bytes', async () => {
  const target = asset();
  const saved = [];
  const stream = await createWritableAssetHandle(target, (bytes) =>
    saved.push(bytes),
  ).createWritable();
  await stream.close();

  assert.deepEqual(Array.from(target.data), [1, 2, 3]);
  assert.equal(saved.length, 1);
  assert.deepEqual(Array.from(saved[0]), [1, 2, 3]);
});

test('rejects writes after the stream closes and non-byte payloads', async () => {
  const stream = await createWritableAssetHandle(asset(), () => undefined).createWritable();
  await assert.rejects(stream.write('text'), /Only bytes can be written/);
  await stream.close();
  await assert.rejects(stream.write(Uint8Array.of(1)), /closed/);
});

test('refuses to hand out a handle for non-binary assets', () => {
  assert.throws(
    () => createWritableAssetHandle(asset({ kind: 'image' }), () => undefined),
    /Unavailable writable asset/,
  );
});
