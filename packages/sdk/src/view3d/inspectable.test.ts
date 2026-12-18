import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toTimePs } from '@mica-js/core';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildDevice } from '../build/unified-build.js';
import { createDirectoryRegistry, readDirectoryPackage } from '../fused/node.js';
import { createHeadlessRuntime } from '../fused/runtime.js';
import {
  assembleScene3DElectrical,
  createInspectableView3DAudio,
  createInspectableView3DRenderScene,
  createView3DSession,
} from './index.js';

const CONSOLE_ID = '11111111-1111-4111-8111-111111111111';

function loadJs(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

describe('InspectableView3DRenderScene and InspectableView3DAudio', () => {
  it('tracks silent setValue vs interactive control events, knob snapping, LEDs, and meshes', async () => {
    const scene = createInspectableView3DRenderScene();
    const events: { value: number; delta: number }[] = [];

    const knob = scene.addControl('u1', {
      kind: 'knob',
      id: 'gain',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      radiusMm: 10,
      steps: 5,
      defaultValue: 0.5,
    });
    const continuous = scene.addControl('u1', {
      kind: 'knob',
      id: 'enc',
      pose: { positionMm: [20, 0, 0], orientation: [0, 0, 0, 1] },
      radiusMm: 10,
      continuous: true,
      defaultValue: 0,
    });
    const btn = scene.addControl('u1', {
      kind: 'button',
      id: 'fire',
      pose: { positionMm: [40, 0, 0], orientation: [0, 0, 0, 1] },
      radiusMm: 8,
    });
    knob.onDidChange((e) => events.push(e));

    // View-driven setValue updates value silently without triggering onDidChange.
    knob.setValue(0.24);
    expect(knob.value).toBeCloseTo(0.25, 6);
    expect(events).toHaveLength(0);

    const inst = scene.instance('u1');
    // Test-driven set() snaps, updates history, and triggers onDidChange.
    expect(inst.control('gain').set(0.99)).toBe(1);
    expect(events).toEqual([{ value: 1, delta: 0.75 }]);
    // Calling with the already active normalized value does not fire a duplicate event.
    expect(inst.control('gain').set(1.2)).toBe(1);
    expect(events).toHaveLength(1);
    expect(() => inst.control('gain').toggle()).toThrow();

    expect(inst.control('enc').set(2.6)).toBe(3);
    expect(inst.control('fire').press()).toBe(1);
    expect(inst.control('fire').release()).toBe(0);
    expect(inst.control('fire').toggle()).toBe(1);

    const led = scene.addLed('u1', {
      id: 'status',
      pose: { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] },
      color: '#22c55e',
      initialIntensity: 0.25,
    });
    led.set(1.2, '#ef4444');
    expect(inst.led('status').intensity).toBe(1.2);
    expect(inst.led('status').color).toBe('#ef4444');
    expect(inst.led('status').history).toEqual([{ intensity: 1.2, color: '#ef4444' }]);

    const initialBuf = new Uint8Array([1, 2, 3, 4]);
    const mesh = scene.addMesh('u1', {
      id: 'screen',
      color: '#ffffff',
      verticesMm: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      triangles: [0, 1, 2],
      uvs: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
      texture: { width: 1, height: 1, format: 'rgba', data: initialBuf },
    });
    mesh.setEmissive(0.8);
    mesh.setEmissive(1.5, 'core');
    const nextBuf = new Uint8Array([10, 20, 30, 40]);
    mesh.updateTexture({ width: 1, height: 1, format: 'rgba', data: nextBuf });
    nextBuf[0] = 0; // Verify snapshot isolation
    expect(inst.mesh('screen').emissive).toBe(0.8);
    expect(inst.mesh('screen').nodeEmissive).toEqual({ core: 1.5 });
    expect(inst.mesh('screen').textureUpdateCount).toBe(1);
    expect(Array.from(inst.mesh('screen').lastTexture!.data)).toEqual([10, 20, 30, 40]);

    const screenHandle = scene.addScreen('u1', {
      id: 'oled',
      label: 'OLED',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [20, 10],
      width: 4,
      height: 2,
      backgroundColor: '#010203',
      initialFrame: {
        width: 4,
        height: 2,
        format: 'gray',
        data: new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]),
      },
    });
    expect(inst.screens().map((s) => s.id)).toEqual(['oled']);
    expect(inst.screen('oled').presentCount).toBe(0);
    expect(inst.screen('oled').brightness).toBe(1);
    expect(inst.screen('oled').lastFrame?.data.slice(0, 4)).toEqual(
      new Uint8Array([10, 10, 10, 255]),
    );

    screenHandle.presentRect(1, 0, {
      width: 2,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([100, 150, 200, 255, 110, 160, 210, 255]),
    });
    expect(inst.screen('oled').presentCount).toBe(1);
    expect(inst.screen('oled').lastFrame?.data.slice(4, 12)).toEqual(
      new Uint8Array([100, 150, 200, 255, 110, 160, 210, 255]),
    );
    expect(() =>
      screenHandle.presentRect(3, 0, {
        width: 2,
        height: 1,
        format: 'rgba',
        data: new Uint8Array(8),
      }),
    ).toThrow('out of bounds');

    screenHandle.present({
      width: 2,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]),
    });
    expect(inst.screen('oled').width).toBe(2);
    expect(inst.screen('oled').height).toBe(1);
    expect(inst.screen('oled').presentCount).toBe(2);

    screenHandle.setBrightness(0.25);
    expect(inst.screen('oled').brightness).toBe(0.25);
    screenHandle.clear();
    expect(inst.screen('oled').lastFrame).toBeUndefined();

    scene.dispose();
    expect(continuous.value).toBe(3);
    expect(btn.value).toBe(1);
  });

  it('records tones and streams on InspectableView3DAudioHandle', async () => {
    const audioHandle = createInspectableView3DAudio();
    const stateSpy = vi.fn();
    audioHandle.audio.onDidChangeState(stateSpy);

    const tone = audioHandle.audio.tone({ type: 'square', frequency: 440, volume: 0.5 });
    tone.set({ frequency: 880, volume: 0.8 }, { rampMs: 10 });
    tone.stop();
    await expect(tone.ended).resolves.toEqual({ reason: 'stopped' });

    const stream = audioHandle.audio.createStream({
      sampleRate: 16000,
      channels: 1,
      bufferMs: 100,
    });
    await expect(stream.write(new Float32Array(2000))).resolves.toBe(true);
    stream.clear();
    stream.end();
    await expect(stream.ended).resolves.toEqual({ reason: 'finished' });

    expect(audioHandle.tones).toEqual([
      {
        id: 'tone-1',
        type: 'square',
        initialFrequency: 440,
        initialVolume: 0.5,
        frequency: 880,
        volume: 0.8,
        stopped: true,
        endReason: 'stopped',
        updates: [{ frequency: 880, volume: 0.8, rampMs: 10 }],
      },
    ]);
    expect(audioHandle.streams).toMatchObject([
      {
        id: 'stream-2',
        sampleRate: 16000,
        channels: 1,
        format: 'f32',
        writtenFrames: 2000,
        clearedCount: 1,
        ended: true,
        closed: false,
        state: 'ended',
        endReason: 'finished',
      },
    ]);

    audioHandle.setState('suspended');
    expect(stateSpy).toHaveBeenCalledWith('suspended');
    audioHandle.reset();
    expect(audioHandle.tones).toEqual([]);
    expect(audioHandle.streams).toEqual([]);
    audioHandle.dispose();
  });

  describe('integration with control-console package', () => {
    let tempRoot = '';
    let registry: ReturnType<typeof createDirectoryRegistry>;
    let document: Scene3DDocument;

    beforeAll(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), 'mica-inspectable-console-'));
      const src = fileURLToPath(
        new URL('../../../../docs/examples/view3d/control-console', import.meta.url),
      );
      const work = join(tempRoot, 'control-console');
      await cp(src, work, { recursive: true });
      const { outDir } = await buildDevice({
        root: work,
        manifest: 'package.json',
        model: 'src/model.ddl',
        outDir: join(work, 'dist'),
      });
      const pkg = await readDirectoryPackage(outDir);
      registry = createDirectoryRegistry({ [pkg.lock.id]: outDir });
      document = {
        version: 2,
        dependencies: {
          [pkg.lock.id]: { version: pkg.lock.version, integrity: pkg.lock.integrity },
        },
        instances: [
          {
            id: CONSOLE_ID,
            device: pkg.lock.id,
            pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
          },
        ],
        mounts: [],
        connections: [],
      };
    });

    afterAll(async () => {
      if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
    });

    it('drives model methods, pins, LEDs, and OLED texture from inspectable 3D controls', async () => {
      const session = await createView3DSession({
        document,
        registry,
        loadModule: loadJs,
        createRenderScene: createInspectableView3DRenderScene,
        openAudio: () => createInspectableView3DAudio(),
      });

      const assembled = assembleScene3DElectrical(document, session.placements);
      expect(assembled.ok).toBe(true);
      if (!assembled.ok) return;

      const runtime = await createHeadlessRuntime({
        document: assembled.document,
        registry,
        loadModule: async (files, path) => loadJs(await files.read(path)),
        step: toTimePs(1, 'ms'),
      });

      try {
        await session.enterRun((id) => runtime.getModel(id));
        await runtime.step();

        const view = session.renderScene.instance(CONSOLE_ID);
        expect(view.led('led-grip').intensity).toBe(0);

        view.control('grip').toggle();
        view.control('gain').set(0.8);
        await runtime.step();

        const modelState = (await runtime.getModel(CONSOLE_ID).methods.getState!(null)) as {
          grip: boolean;
          gain: number;
          gainVoltage: number;
        };
        expect(modelState.grip).toBe(true);
        expect(modelState.gain).toBeCloseTo(0.8, 4);
        expect(view.led('led-grip').intensity).toBeGreaterThan(1);
        expect(view.screen('oled').presentCount).toBeGreaterThanOrEqual(2);
        expect(view.screen('oled').width).toBe(64);
        expect(view.screen('oled').height).toBe(28);

        const pins = runtime.readPinSamples?.() ?? [];
        expect(
          pins.find((p) => p.instanceId === CONSOLE_ID && p.pin === 'GAIN_OUT')?.voltage,
        ).toBeCloseTo(0.8 * 3.3, 1);
      } finally {
        await runtime.dispose();
        session.dispose();
      }
    });
  });

  it('tracks and programmatically triggers View3DTouchSurface events', () => {
    const scene = createInspectableView3DRenderScene();
    const received: unknown[] = [];
    const handle = scene.addTouchSurface('inst-1', {
      id: 'pad',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [100, 100],
      trackMove: true,
    });
    const sub = handle.onDidTouch((ev) => received.push(ev));

    const insp = scene.instance('inst-1').touchSurface('pad');
    insp.trigger({
      phase: 'down',
      u: 0.25,
      v: 0.75,
      localPointMm: [-25, -25, 0],
      instancePointMm: [-25, -25, 0],
    });
    insp.trigger({
      phase: 'up',
      u: 1.5,
      v: -0.2,
      localPointMm: [50, 50, 0],
      instancePointMm: [50, 50, 0],
    });

    expect(received).toHaveLength(2);
    expect(insp.events).toHaveLength(2);
    expect(insp.events[1]).toEqual({
      phase: 'up',
      u: 1,
      v: 0,
      localPointMm: [50, 50, 0],
      instancePointMm: [50, 50, 0],
    });
    expect(scene.instance('inst-1').touchSurfaces()).toHaveLength(1);

    sub.dispose();
    scene.dispose();
  });
});
