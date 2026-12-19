import { describe, expect, it } from 'vitest';
import example from '../../../../docs/examples/robot-workbench.scene3d.json';
import {
  DEFAULT_SCENE_3D_PHYSICS,
  openScene3D,
  openScene3DSession,
  prepareScene3DRun,
  resolveScene3DPhysics,
  sampleScene3DPathPoints,
  SCENE_3D_VERSION,
  smoothScene3DPathPoints,
} from './index';
import type { Scene3DDocument, Scene3DOpenResult } from './index';

const pose = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] } as const;
const empty: Scene3DDocument = {
  version: SCENE_3D_VERSION,
  dependencies: {},
  instances: [],
  mounts: [],
  connections: [],
};
const bodies = new Map([['arm-1', new Set(['wrist'])]]);

function documentOf(result: Scene3DOpenResult): Scene3DDocument {
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.document;
}

function sessionOf(input: unknown) {
  const result = openScene3DSession(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.session;
}

describe('module scene document', () => {
  it('saves and reopens the workshop example, including the wrist and explicit wires', () => {
    const session = sessionOf(JSON.stringify(example));
    const saved = session.execute({ type: 'save' });
    if (!saved.ok) throw new Error(JSON.stringify(saved.diagnostics));
    const reopened = prepareScene3DRun(saved.text, bodies);
    expect(reopened).toMatchObject({ ok: true, diagnostics: [] });
    expect(documentOf(reopened)).toEqual(example);
    expect(session.canUndo).toBe(false);
  });

  it('undoes and redoes recoloring without changing either contact', () => {
    const session = sessionOf(example);
    const [wire, ...otherWires] = session.document.connections;
    if (wire === undefined) throw new Error('Expected a wire in the example.');
    const recolored = { ...wire, color: '#2583eb' };
    expect(
      session.execute({
        type: 'replace',
        document: { ...session.document, connections: [recolored, ...otherWires] },
      }).ok,
    ).toBe(true);
    session.execute({ type: 'undo' });
    expect(session.document.connections[0]).toEqual(wire);
    session.execute({ type: 'redo' });
    const saved = session.execute({ type: 'save' });
    if (!saved.ok) throw new Error(JSON.stringify(saved.diagnostics));
    expect(documentOf(openScene3D(saved.text)).connections).toEqual([recolored, ...otherWires]);
  });

  it('preserves optional connector IDs on wire ends and rejects extra endpoint fields', () => {
    const [first] = example.connections;
    if (first === undefined) throw new Error('Expected a wire in the example.');
    const opened = openScene3D(example);
    expect(documentOf(opened).connections[0]?.from).toEqual({
      instance: 'board-1',
      connector: 'header',
      contact: 'pa0-pad',
    });
    const wires = example.connections.map(({ from, to, ...wire }) => ({
      ...wire,
      from: { instance: from.instance, contact: from.contact },
      to: { instance: to.instance, contact: to.contact },
    }));
    expect(openScene3D({ ...example, connections: wires })).toMatchObject({
      ok: true,
      diagnostics: [],
    });
    const withPin = openScene3D({
      ...example,
      connections: [
        {
          ...first,
          from: { ...first.from, pin: 'GND' },
        },
      ],
    });
    expect(withPin).toMatchObject({ ok: true, diagnostics: [] });
    if (withPin.ok) {
      expect('pin' in withPin.document.connections[0]!.from).toBe(false);
    }
  });

  it('reads manual wire waypoints and rejects invalid point shapes', () => {
    const [first] = example.connections;
    if (first === undefined) throw new Error('Expected a wire in the example.');
    expect(documentOf(openScene3D(example)).connections[0]?.waypoints).toEqual(first.waypoints);
    expect(
      openScene3D({
        ...example,
        connections: [{ ...first, waypoints: [{ positionMm: [1, 2] }] }],
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'schema/invalid-value', pointer: '/connections/0/waypoints/0/positionMm' },
      ],
    });
    const many = Array.from({ length: 33 }, () => ({ positionMm: [0, 0, 0] }));
    expect(openScene3D({ ...example, connections: [{ ...first, waypoints: many }] })).toMatchObject(
      {
        ok: false,
        diagnostics: [{ code: 'schema/invalid-value', pointer: '/connections/0/waypoints' }],
      },
    );
  });

  it('reports invalid colors at their wire field', () => {
    expect(
      openScene3D({
        ...example,
        connections: example.connections
          .slice(0, 2)
          .map((wire) => ({ ...wire, color: '#FF000080' })),
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'schema/invalid-value', pointer: '/connections/0/color' },
        { code: 'schema/invalid-value', pointer: '/connections/1/color' },
      ],
    });
  });

  it('rejects semantic wire IDs and UUIDs of other versions at the ID field', () => {
    const wire = example.connections[0];
    expect(
      openScene3D({
        ...example,
        connections: [
          { ...wire, id: 'wire-trigger' },
          { ...wire, id: '0b6d118c-b1d7-7bc7-9bfd-ec5f93c82745' },
        ],
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'schema/invalid-value', pointer: '/connections/0/id' },
        { code: 'schema/invalid-value', pointer: '/connections/1/id' },
      ],
    });
  });

  it('inserts disconnected template copies and undoes or redoes each complete transaction', () => {
    const session = sessionOf(empty);
    const template = documentOf(openScene3D(example));
    expect(session.execute({ type: 'insertTemplate', template }).ok).toBe(true);
    const first = session.document;
    expect(first.dependencies).toEqual(template.dependencies);
    expect(session.execute({ type: 'insertTemplate', template }).ok).toBe(true);
    const second = session.document;

    const firstIds = first.instances.map(({ id }) => id);
    const secondIds = second.instances.slice(first.instances.length).map(({ id }) => id);
    expect(new Set([...firstIds, ...secondIds]).size).toBe(template.instances.length * 2);
    expect(
      secondIds.every((id) => !template.instances.some((instance) => instance.id === id)),
    ).toBe(true);
    const copiedMounts = second.mounts.slice(first.mounts.length);
    expect(copiedMounts).toHaveLength(template.mounts.length);
    expect(
      copiedMounts.map(({ child, parent }) => [
        secondIds.indexOf(child),
        secondIds.indexOf(parent.instance),
      ]),
    ).toEqual([
      [2, 0],
      [3, 2],
      [4, 2],
    ]);
    expect(copiedMounts.at(-1)?.parent.body).toBe('wrist');
    const copiedConnections = second.connections.slice(first.connections.length);
    expect(
      copiedConnections.map(({ from, to }) => [
        secondIds.indexOf(from.instance),
        secondIds.indexOf(to.instance),
      ]),
    ).toEqual([
      [3, 4],
      [4, 3],
      [3, 4],
      [3, 2],
    ]);
    expect(
      copiedConnections.map(({ from, to, color }) => [from.contact, to.contact, color]),
    ).toEqual(template.connections.map(({ from, to, color }) => [from.contact, to.contact, color]));
    expect(copiedConnections[0]?.waypoints).toEqual(template.connections[0]?.waypoints);
    expect(new Set(second.connections.map(({ id }) => id)).size).toBe(
      template.connections.length * 2,
    );

    session.execute({ type: 'undo' });
    expect(session.document).toBe(first);
    session.execute({ type: 'undo' });
    expect(session.document).toEqual(empty);
    session.execute({ type: 'redo' });
    session.execute({ type: 'redo' });
    expect(session.document).toBe(second);
  });

  it('preserves damaged records for repair and rejects them at the run boundary', () => {
    const good = documentOf(openScene3D(example));
    const damaged = {
      ...good,
      mounts: [
        ...good.mounts,
        { child: 'board-1', parent: { instance: 'removed' }, localPose: pose },
        { child: 'chassis-1', parent: { instance: 'arm-1' }, localPose: pose },
      ],
    };
    const opened = openScene3D(damaged, new Map([['arm-1', new Set<string>()]]));
    expect(documentOf(opened).mounts).toEqual(damaged.mounts);
    expect(opened.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'mount/unknown-body', pointer: '/mounts/2/parent/body' }),
        expect.objectContaining({ code: 'mount/multiple-parents', pointer: '/mounts/3/child' }),
        expect.objectContaining({
          code: 'mount/unknown-instance',
          pointer: '/mounts/3/parent/instance',
        }),
        expect.objectContaining({ code: 'mount/cycle', pointer: '/mounts/4/parent/instance' }),
      ]),
    );
    expect(prepareScene3DRun(damaged, bodies).ok).toBe(false);
    expect(prepareScene3DRun(good, new Map())).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'mount/bodies-unregistered', pointer: '/mounts/2/parent/body' }],
    });
    expect(prepareScene3DRun(good, new Map([['arm-1', new Set<string>()]])).ok).toBe(false);

    const session = sessionOf(damaged);
    const saved = session.execute({ type: 'save' });
    if (!saved.ok) throw new Error(JSON.stringify(saved.diagnostics));
    expect(documentOf(openScene3D(saved.text)).mounts).toEqual(damaged.mounts);
    expect(session.execute({ type: 'replace', document: good }).ok).toBe(true);
    session.execute({ type: 'undo' });
    expect(session.document.mounts).toEqual(damaged.mounts);
    session.execute({ type: 'redo' });
    expect(session.execute({ type: 'replace', document: damaged }).ok).toBe(false);
    expect(session.document).toEqual(good);
  });

  it('rejects an external template relation and conflicting locks without mutating history', () => {
    const scene = documentOf(openScene3D(example));
    const session = sessionOf(scene);
    const before = session.document;
    const template = { ...scene, instances: scene.instances.filter(({ id }) => id !== 'board-1') };
    expect(session.execute({ type: 'insertTemplate', template })).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'mount/unknown-instance', pointer: '/mounts/1/child' },
        { code: 'connection/unknown-endpoint', pointer: '/connections/0/from/instance' },
        { code: 'connection/unknown-endpoint', pointer: '/connections/1/to/instance' },
        { code: 'connection/unknown-endpoint', pointer: '/connections/2/from/instance' },
        { code: 'connection/unknown-endpoint', pointer: '/connections/3/from/instance' },
      ],
    });
    const different = {
      ...scene,
      dependencies: {
        ...scene.dependencies,
        'demo:arm': { version: '2.0.0', integrity: `sha256:${'ab'.repeat(32)}` },
      },
    };
    expect(session.execute({ type: 'insertTemplate', template: different })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'scene/dependency-conflict', pointer: '/dependencies/demo:arm' }],
    });
    expect(session.document).toBe(before);
    expect(session.canUndo).toBe(false);
  });

  it.each([
    { version: 1, world: {}, environment: {}, entities: [] },
    { version: 1, name: 'robot-car', schematic: 'robot.sch', entities: [] },
  ])('rejects the legacy format with a specific diagnostic', (legacy) => {
    expect(openScene3DSession(JSON.stringify(legacy))).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'scene/legacy-format', pointer: '/version' }],
    });
  });

  it('rejects invalid and duplicate instance names', () => {
    expect(
      openScene3D({
        ...example,
        instances: example.instances.map((instance, index) =>
          index === 0 ? { ...instance, name: '   ' } : instance,
        ),
      }),
    ).toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: 'instance/invalid-name',
          pointer: '/instances/0/name',
        }),
      ],
    });
    expect(
      openScene3D({
        ...example,
        instances: example.instances.map((instance, index) =>
          index < 2 ? { ...instance, name: '车身' } : instance,
        ),
      }),
    ).toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: 'instance/duplicate-name',
          pointer: '/instances/1/name',
        }),
      ],
    });
  });

  it('suffixes template names already used by the scene', () => {
    const session = sessionOf(empty);
    const template = documentOf(
      openScene3D({
        ...example,
        instances: example.instances.map((instance, index) => {
          const copy = { ...instance } as Record<string, unknown>;
          delete copy['name'];
          return index === 0 ? { ...copy, name: '车身' } : copy;
        }),
      }),
    );
    expect(session.execute({ type: 'insertTemplate', template }).ok).toBe(true);
    expect(session.execute({ type: 'insertTemplate', template }).ok).toBe(true);
    expect(
      session.document.instances.flatMap(({ name }) => (name === undefined ? [] : [name])),
    ).toEqual(['车身', '车身 2']);
  });

  it('rejects an invalid lock and non-unit quaternion at their field paths', () => {
    expect(
      openScene3D({
        ...example,
        dependencies: {
          ...example.dependencies,
          'demo:chassis': { version: '^1.0.0', integrity: 'invalid' },
        },
        instances: [
          { id: 'chassis-1', device: 'demo:chassis', pose: { ...pose, orientation: [0, 0, 0, 0] } },
        ],
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'schema/invalid-value', pointer: '/dependencies/demo:chassis/version' },
        { code: 'schema/invalid-value', pointer: '/dependencies/demo:chassis/integrity' },
        { code: 'schema/invalid-value', pointer: '/instances/0/pose/orientation' },
      ],
    });
  });

  it('parses optional top-level physics configuration, resolves defaults, and preserves it on template insert', () => {
    const withPhysics = openScene3D({
      ...empty,
      physics: {
        gravityMmS2: [0, -9810, 0],
        stepMs: 2,
        substeps: 4,
        ground: { enabled: true, yMm: -5, friction: [0.95, 0.02], restitution: 0.1 },
      },
    });
    expect(withPhysics).toMatchObject({ ok: true, diagnostics: [] });
    const doc = documentOf(withPhysics);
    expect(resolveScene3DPhysics(doc.physics)).toEqual({
      gravityMmS2: [0, -9810, 0],
      stepMs: 2,
      substeps: 4,
      ground: {
        enabled: true,
        yMm: -5,
        friction: [0.95, 0.02, DEFAULT_SCENE_3D_PHYSICS.ground.friction[2]],
        restitution: 0.1,
      },
      geoOrigin: DEFAULT_SCENE_3D_PHYSICS.geoOrigin,
      earthMagneticFieldUt: DEFAULT_SCENE_3D_PHYSICS.earthMagneticFieldUt,
    });
    expect(resolveScene3DPhysics({ ground: false }).ground.enabled).toBe(false);
    expect(resolveScene3DPhysics(undefined)).toEqual(DEFAULT_SCENE_3D_PHYSICS);

    const session = sessionOf(doc);
    expect(
      session.execute({ type: 'insertTemplate', template: documentOf(openScene3D(example)) }).ok,
    ).toBe(true);
    expect(session.document.physics).toEqual(doc.physics);
  });

  it.each(['fast', 'precise'] as const)('saves and reopens %s physics accuracy', (accuracy) => {
    const session = sessionOf({ ...empty, physics: { accuracy, stepMs: 1, substeps: 2 } });
    const saved = session.execute({ type: 'save' });
    if (!saved.ok) throw new Error(JSON.stringify(saved.diagnostics));
    expect(documentOf(openScene3D(saved.text)).physics).toEqual({
      accuracy,
      stepMs: 1,
      substeps: 2,
    });
  });

  it('rejects out-of-range physics fields with physics/invalid-config at exact JSON pointers', () => {
    const bad = openScene3D({
      ...empty,
      physics: {
        accuracy: 'auto',
        gravityMmS2: [0, Number.NaN, 0],
        stepMs: 25,
        substeps: 0,
        ground: { yMm: Number.POSITIVE_INFINITY, friction: [-0.1], restitution: 1.5 },
      },
    });
    expect(bad).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'physics/invalid-config', pointer: '/physics/accuracy' },
        { code: 'physics/invalid-config', pointer: '/physics/gravityMmS2' },
        { code: 'physics/invalid-config', pointer: '/physics/stepMs' },
        { code: 'physics/invalid-config', pointer: '/physics/substeps' },
        { code: 'physics/invalid-config', pointer: '/physics/ground/yMm' },
        { code: 'physics/invalid-config', pointer: '/physics/ground/friction' },
        { code: 'physics/invalid-config', pointer: '/physics/ground/restitution' },
      ],
    });
  });

  it('validates and resolves ground.texture with defaults and range checks', () => {
    const withTexture = openScene3D({
      ...empty,
      physics: {
        ground: {
          enabled: true,
          texture: { src: 'data:image/png;base64,iVBOR' },
        },
      },
    });
    expect(withTexture).toMatchObject({ ok: true, diagnostics: [] });
    expect(resolveScene3DPhysics(documentOf(withTexture).physics).ground.texture).toEqual({
      src: 'data:image/png;base64,iVBOR',
      sizeMm: [1000, 1000],
      repeat: false,
    });

    const withCustom = openScene3D({
      ...empty,
      physics: {
        ground: {
          texture: { src: 'https://example.com/track.png', sizeMm: [1800, 1200], repeat: true },
        },
      },
    });
    expect(withCustom).toMatchObject({ ok: true, diagnostics: [] });
    expect(resolveScene3DPhysics(documentOf(withCustom).physics).ground.texture).toEqual({
      src: 'https://example.com/track.png',
      sizeMm: [1800, 1200],
      repeat: true,
    });

    const badTexture = openScene3D({
      ...empty,
      physics: {
        ground: {
          texture: {
            src: '   ',
            sizeMm: [0, -10] as unknown as [number, number],
            repeat: 'yes' as unknown as boolean,
          },
        },
      },
    });
    expect(badTexture).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'physics/invalid-config', pointer: '/physics/ground/texture/src' },
        { code: 'physics/invalid-config', pointer: '/physics/ground/texture/sizeMm' },
        { code: 'physics/invalid-config', pointer: '/physics/ground/texture/repeat' },
      ],
    });

    const withAsset = openScene3D({
      ...empty,
      physics: {
        ground: {
          texture: {
            assetId: 'asset-track-1',
            name: 'track.png',
            sizeMm: [640, 420],
            repeat: true,
          },
        },
      },
    });
    expect(withAsset).toMatchObject({ ok: true, diagnostics: [] });
    expect(resolveScene3DPhysics(documentOf(withAsset).physics).ground.texture).toEqual({
      assetId: 'asset-track-1',
      name: 'track.png',
      sizeMm: [640, 420],
      repeat: true,
    });

    expect(
      openScene3D({
        ...empty,
        physics: {
          ground: {
            texture: { sizeMm: [640, 420] } as unknown as { src: string },
          },
        },
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'physics/invalid-config', pointer: '/physics/ground/texture' }],
    });

    expect(
      openScene3D({
        ...empty,
        physics: {
          ground: {
            texture: { assetId: 'asset-track-1', src: 'data:image/png;base64,iVBOR' },
          },
        },
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'physics/invalid-config', pointer: '/physics/ground/texture' }],
    });
  });

  it('persists optional instance.viewLayout without polluting undo/redo history', () => {
    const baseDoc = documentOf(openScene3D(example));
    const targetId = baseDoc.instances[0]!.id;
    const layout = {
      properties: { height: 220, collapsed: false },
      views: [
        { viewId: 'telemetry', location: 'floating' as const, height: 240, collapsed: false },
      ],
    };

    const session = sessionOf({
      ...baseDoc,
      instances: baseDoc.instances.map((inst) =>
        inst.id === targetId ? { ...inst, viewLayout: layout } : inst,
      ),
    });
    expect(session.document.instances[0]?.viewLayout).toEqual(layout);
    const savedInitial = session.execute({ type: 'save' });
    if (!savedInitial.ok || savedInitial.text === undefined) {
      throw new Error('Expected save to succeed');
    }
    expect(documentOf(openScene3D(savedInitial.text)).instances[0]?.viewLayout).toEqual(layout);

    expect(session.canUndo).toBe(false);
    const updatedLayout = {
      properties: { height: 180, collapsed: true },
      views: [{ viewId: 'telemetry', location: 'sidebar' as const, height: 200, collapsed: false }],
    };
    const setResult = session.execute({
      type: 'setViewLayout',
      instanceId: targetId,
      layout: updatedLayout,
    });
    expect(setResult.ok).toBe(true);
    expect(session.canUndo).toBe(false);
    expect(session.canRedo).toBe(false);
    expect(session.document.instances[0]?.viewLayout).toEqual(updatedLayout);

    const cleared = session.execute({
      type: 'setViewLayout',
      instanceId: targetId,
      layout: undefined,
    });
    expect(cleared.ok).toBe(true);
    expect(session.document.instances[0]?.viewLayout).toBeUndefined();

    expect(
      openScene3D({
        ...baseDoc,
        instances: baseDoc.instances.map((inst) =>
          inst.id === targetId
            ? {
                ...inst,
                viewLayout: {
                  properties: { height: 0, collapsed: false },
                  views: [],
                },
              }
            : inst,
        ),
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'document/invalid-view-layout',
          pointer: '/instances/0/viewLayout/properties/height',
        },
      ],
    });
  });

  it('parses optional geoOrigin and earthMagneticFieldUt and rejects invalid ranges', () => {
    const valid = openScene3D({
      ...empty,
      physics: {
        geoOrigin: { latDeg: 39.9042, lonDeg: 116.4074, altM: 43, headingDeg: 90 },
        earthMagneticFieldUt: [1.5, -40, -28],
      },
    });
    expect(valid).toMatchObject({ ok: true, diagnostics: [] });
    expect(resolveScene3DPhysics(documentOf(valid).physics)).toMatchObject({
      geoOrigin: { latDeg: 39.9042, lonDeg: 116.4074, altM: 43, headingDeg: 90 },
      earthMagneticFieldUt: [1.5, -40, -28],
    });

    const invalid = openScene3D({
      ...empty,
      physics: {
        geoOrigin: { latDeg: 95, lonDeg: -200, altM: Number.NaN },
        earthMagneticFieldUt: [1, 2],
      },
    });
    expect(invalid).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'physics/invalid-config', pointer: '/physics/geoOrigin/latDeg' },
        { code: 'physics/invalid-config', pointer: '/physics/geoOrigin/lonDeg' },
        { code: 'physics/invalid-config', pointer: '/physics/geoOrigin/altM' },
        { code: 'physics/invalid-config', pointer: '/physics/earthMagneticFieldUt' },
      ],
    });
  });

  it('validates and samples scene paths (magnetic, tape, wall) including closed smooth curves', () => {
    const valid = openScene3D({
      ...empty,
      paths: [
        {
          id: 'em-track',
          name: '电磁引导线',
          kind: 'magnetic',
          pointsMm: [
            [-200, 1, -200],
            [200, 1, -200],
            [200, 1, 200],
            [-200, 1, 200],
          ],
          closed: true,
          smooth: true,
          magnetic: { channel: 'ac', currentA: 2.5 },
        },
        {
          id: 'tape-1',
          kind: 'tape',
          pointsMm: [
            [-100, 0, 0],
            [0, 35, 0],
            [100, 0, 0],
          ],
          sampledPointsMm: [
            [-100, 0.6, 0],
            [-50, 18.1, 0],
            [0, 35.6, 0],
            [50, 18.1, 0],
            [100, 0.6, 0],
          ],
          widthMm: 22,
          color: '#111111',
          reflectance: 0.08,
          magnetic: { currentA: 1.0 },
        },
        {
          id: 'wall-1',
          kind: 'wall',
          pointsMm: [
            [-300, 0, -300],
            [300, 0, -300],
          ],
          heightMm: 120,
          thicknessMm: 15,
          color: '#475569',
        },
      ],
    });
    expect(valid).toMatchObject({ ok: true, diagnostics: [] });
    const doc = documentOf(valid);
    expect(doc.paths).toHaveLength(3);

    const smoothed = smoothScene3DPathPoints(doc.paths![0]!.pointsMm, true, 40);
    expect(smoothed.length).toBeGreaterThan(20);
    expect(sampleScene3DPathPoints(doc.paths![1]!)).toEqual(doc.paths![1]!.sampledPointsMm);
    expect(sampleScene3DPathPoints(doc.paths![2]!)).toEqual(doc.paths![2]!.pointsMm);

    const duplicate = openScene3D({
      ...empty,
      paths: [
        {
          id: 'dup-path',
          kind: 'magnetic',
          pointsMm: [
            [0, 0, 0],
            [100, 0, 0],
          ],
        },
        {
          id: 'dup-path',
          kind: 'wall',
          pointsMm: [
            [0, 0, 50],
            [100, 0, 50],
          ],
        },
      ],
    });
    expect(duplicate).toMatchObject({
      ok: true,
      diagnostics: [{ code: 'document/duplicate-id', pointer: '/paths/1/id' }],
    });

    const invalid = openScene3D({
      ...empty,
      paths: [
        {
          id: 'bad',
          kind: 'laser' as unknown as 'magnetic',
          pointsMm: [[0, 0, 0]],
          widthMm: -5,
          color: 'red',
          reflectance: 2,
          magnetic: { currentA: Number.NaN },
        },
      ],
    });
    expect(invalid).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'schema/invalid-value', pointer: '/paths/0/kind' },
        { code: 'schema/invalid-value', pointer: '/paths/0/pointsMm' },
        { code: 'schema/invalid-value', pointer: '/paths/0/widthMm' },
        { code: 'schema/invalid-value', pointer: '/paths/0/color' },
        { code: 'schema/invalid-value', pointer: '/paths/0/reflectance' },
        { code: 'schema/invalid-value', pointer: '/paths/0/magnetic/currentA' },
      ],
    });
  });

  it('parses, validates, and round-trips optional top-level editor state with tolerant references', () => {
    const baseDoc = documentOf(openScene3D(example));
    const targetId = baseDoc.instances[0]!.id;
    const editor = {
      camera: {
        mode: 'perspective' as const,
        targetMm: [10, 20, -5] as const,
        positionMm: [210, 140, 180] as const,
        follow: true,
      },
      screens: [
        {
          instance: targetId,
          screen: 'oled',
          location: 'floating' as const,
          height: 200,
          collapsed: false,
          floatingBounds: { x: 40, y: 30, width: 300, height: 180 },
          filterOverride: 'linear' as const,
        },
        {
          // Tolerant reference to a non-existent instance does not block open or run
          instance: 'missing-instance',
          screen: 'aux',
          location: 'sidebar' as const,
          collapsed: true,
        },
      ],
      cameraPreview: {
        enabled: true,
        mode: 'grid' as const,
        camera: { instance: 'missing-instance', id: 'front_cam' },
      },
      debugLayers: {
        contacts: false,
        rayArrays: false,
      },
    };

    const opened = openScene3D({ ...baseDoc, editor });
    expect(opened).toMatchObject({ ok: true, diagnostics: [] });
    expect(documentOf(opened).editor).toEqual(editor);

    const runReady = prepareScene3DRun({ ...baseDoc, editor }, bodies);
    expect(runReady).toMatchObject({ ok: true, diagnostics: [] });

    const topDoc = openScene3D({
      ...empty,
      editor: {
        camera: {
          mode: 'top',
          targetMm: [0, 0, 0],
          positionMm: [0, 320, 0],
        },
      },
    });
    expect(topDoc).toMatchObject({ ok: true, diagnostics: [] });

    const legacyTopDoc = openScene3D({
      ...empty,
      editor: {
        camera: {
          mode: 'top',
          targetMm: [0, 0, 0],
          orthoHeightMm: 320,
        },
      },
    });
    expect(legacyTopDoc).toMatchObject({ ok: true, diagnostics: [] });
    expect(documentOf(legacyTopDoc).editor?.camera).toEqual({
      mode: 'top',
      targetMm: [0, 0, 0],
    });

    expect(
      openScene3D({
        ...empty,
        editor: {
          unknownField: 1,
          camera: {
            mode: 'perspective',
            targetMm: [0, 0, 0],
            positionMm: [0, 0, 0],
          },
          screens: [
            {
              instance: 'a',
              screen: 's',
              location: 'floating',
              floatingBounds: { x: 0, y: 0, width: 0, height: 100 },
            },
            { instance: 'a', screen: 's', location: 'sidebar', filterOverride: 'cubic' },
          ],
          cameraPreview: { enabled: true, mode: 'quad' },
          debugLayers: { nope: true },
        },
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'schema/invalid-value', pointer: '/editor/camera/positionMm' },
        { code: 'schema/invalid-value', pointer: '/editor/screens/0/floatingBounds/width' },
        { code: 'schema/invalid-value', pointer: '/editor/screens/1/filterOverride' },
        { code: 'schema/invalid-value', pointer: '/editor/screens/1' },
        { code: 'schema/invalid-value', pointer: '/editor/cameraPreview/mode' },
      ],
    });

    expect(
      openScene3D({
        ...empty,
        editor: {
          camera: { mode: 'perspective', targetMm: [0, 0, 0] },
        },
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'schema/missing-field', pointer: '/editor/camera/positionMm' }],
    });
  });

  it('persists editor state without polluting undo/redo, preserves it across undo/redo, and isolates templates', () => {
    const baseDoc = documentOf(openScene3D(example));
    const firstId = baseDoc.instances[0]!.id;
    const session = sessionOf(baseDoc);

    // Add a new instance via replace so undo stack has an entry
    const addedId = 'added-inst';
    const withAdded = session.execute({
      type: 'replace',
      document: {
        ...baseDoc,
        instances: [
          ...baseDoc.instances,
          { id: addedId, device: baseDoc.instances[0]!.device, pose },
        ],
      },
    });
    expect(withAdded.ok).toBe(true);
    expect(session.canUndo).toBe(true);

    // Update editor state via setEditorState: must NOT add an undo entry or clear redo
    const editorAfter = {
      camera: {
        mode: 'perspective' as const,
        targetMm: [5, 0, 5] as const,
        positionMm: [100, 80, 100] as const,
      },
      screens: [
        { instance: firstId, screen: 'main', location: 'floating' as const },
        { instance: addedId, screen: 'oled', location: 'floating' as const },
      ],
      cameraPreview: { enabled: true, camera: { instance: addedId, id: 'cam0' } },
      debugLayers: { contacts: false },
    };
    const setRes = session.execute({ type: 'setEditorState', editor: editorAfter });
    expect(setRes.ok).toBe(true);
    expect(session.document.editor).toEqual(editorAfter);

    const saved = session.execute({ type: 'save' });
    expect(saved.ok).toBe(true);
    if (saved.ok && saved.text !== undefined) {
      expect(documentOf(openScene3D(saved.text)).editor).toEqual(editorAfter);
    }

    // Undo reverts the added instance, preserves camera/debugLayers/surviving screens, and prunes removed instance refs
    const undone = session.execute({ type: 'undo' });
    expect(undone.ok).toBe(true);
    expect(session.document.instances).toHaveLength(baseDoc.instances.length);
    expect(session.document.editor).toEqual({
      camera: editorAfter.camera,
      screens: [{ instance: firstId, screen: 'main', location: 'floating' }],
      cameraPreview: { enabled: true },
      debugLayers: { contacts: false },
    });

    // Redo preserves current editor state
    const redone = session.execute({ type: 'redo' });
    expect(redone.ok).toBe(true);
    expect(session.document.instances).toHaveLength(baseDoc.instances.length + 1);
    expect(session.document.editor?.camera).toEqual(editorAfter.camera);

    // Template insertion keeps host editor and ignores template editor
    const inserted = session.execute({
      type: 'insertTemplate',
      template: {
        ...empty,
        editor: {
          camera: { mode: 'top', targetMm: [999, 0, 999], positionMm: [999, 500, 999] },
          debugLayers: { colliders: false },
        },
      },
    });
    expect(inserted.ok).toBe(true);
    expect(session.document.editor?.camera).toEqual(editorAfter.camera);
    expect(session.document.editor?.debugLayers).toEqual({ contacts: false });
  });

  it('ignores and omits unknown fields across scene-3d structures', () => {
    const opened = openScene3D({
      ...example,
      futureRoot: { enabled: true },
      physics: {
        accuracy: 'precise',
        futurePhysics: 1,
        ground: { enabled: true, futureGround: true },
      },
      connections: example.connections.map((wire) => ({
        ...wire,
        futureWire: 'ignored',
        from: { ...wire.from, futureEndpoint: 1 },
      })),
      editor: {
        unknownField: 1,
        camera: {
          mode: 'top',
          targetMm: [0, 0, 0],
          positionMm: [0, 320, 0],
          futureCam: true,
        },
        debugLayers: { contacts: false, nope: true },
      },
    });

    expect(opened).toMatchObject({ ok: true, diagnostics: [] });
    if (!opened.ok) return;
    expect('futureRoot' in opened.document).toBe(false);
    expect(opened.document.physics).toEqual({ accuracy: 'precise', ground: { enabled: true } });
    expect('futureWire' in opened.document.connections[0]!).toBe(false);
    expect('futureEndpoint' in opened.document.connections[0]!.from).toBe(false);
    expect(opened.document.editor).toEqual({
      camera: { mode: 'top', targetMm: [0, 0, 0], positionMm: [0, 320, 0] },
      debugLayers: { contacts: false },
    });
  });
});
