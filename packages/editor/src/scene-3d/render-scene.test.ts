import {
  BoxGeometry,
  BufferGeometry,
  DataTexture,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NearestFilter,
  Quaternion,
  Raycaster,
  RGBAFormat,
  Sprite,
  SRGBColorSpace,
  Vector3,
} from 'three';
import { describe, expect, it, vi } from 'vitest';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  PHYSICS_BODY_FLAG_DISCONTINUOUS,
  PHYSICS_BODY_FLAG_VISIBLE,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';

const IDENTITY = [0, 0, 0, 1] as const;

function makePlacement(
  instanceId: string,
  overrides: Partial<View3DPlacement> = {},
): View3DPlacement {
  return {
    instanceId,
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
    mount: undefined,
    bodies: [],
    colliders: [],
    joints: [],
    actuators: [],
    connectors: [],
    contacts: [],
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
    ...overrides,
  };
}

describe('RenderScene.applyBodyPoses', () => {
  it('updates dynamic body world poses, carries mounted child instances, and avoids scale drift', () => {
    const invalidate = vi.fn();
    const scene = new RenderScene(invalidate);

    try {
      scene.place(
        makePlacement('chassis-1', {
          pose: { positionMm: [10, 0, 0], orientation: IDENTITY },
          bodies: [
            {
              id: 'base',
              kind: 'dynamic',
              massKg: 1,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
            },
          ],
        }),
      );

      scene.place(
        makePlacement('payload-1', {
          mount: {
            child: 'payload-1',
            parent: { instance: 'chassis-1', body: 'base' },
            localPose: { positionMm: [0, 20, 0], orientation: IDENTITY },
          },
          bodies: [],
        }),
      );

      invalidate.mockClear();

      // Rotate chassis/base +90 deg around +Z (sends local [0, 20, 0] to [-20, 0, 0])
      // and move its world origin to [120, 50, -30].
      const qz90 = Math.SQRT1_2;
      const bodyPoses = new Float32Array([120, 50, -30, 0, 0, qz90, qz90]);

      scene.applyBodyPoses({ bodyPoses }, [{ instanceId: 'chassis-1', bodyId: 'base' }]);

      expect(invalidate).toHaveBeenCalledTimes(1);

      const baseGroup = scene.frame('chassis-1', 'base')!;
      expect(baseGroup.scale.x).toBe(1);
      expect(baseGroup.scale.y).toBe(1);
      expect(baseGroup.scale.z).toBe(1);

      const baseWorldPos = new Vector3();
      const baseWorldQuat = new Quaternion();
      baseGroup.getWorldPosition(baseWorldPos);
      baseGroup.getWorldQuaternion(baseWorldQuat);
      expect(baseWorldPos.x).toBeCloseTo(120, 4);
      expect(baseWorldPos.y).toBeCloseTo(50, 4);
      expect(baseWorldPos.z).toBeCloseTo(-30, 4);
      expect(baseWorldQuat.z).toBeCloseTo(qz90, 5);
      expect(baseWorldQuat.w).toBeCloseTo(qz90, 5);

      const childGroup = scene.instance('payload-1')!;
      const childWorldPos = new Vector3();
      const childWorldQuat = new Quaternion();
      childGroup.getWorldPosition(childWorldPos);
      childGroup.getWorldQuaternion(childWorldQuat);
      expect(childWorldPos.x).toBeCloseTo(100, 4);
      expect(childWorldPos.y).toBeCloseTo(50, 4);
      expect(childWorldPos.z).toBeCloseTo(-30, 4);
      expect(childWorldQuat.z).toBeCloseTo(qz90, 5);
      expect(childWorldQuat.w).toBeCloseTo(qz90, 5);

      const chassisLive = scene.liveWorldPose('chassis-1');
      expect(chassisLive?.positionMm[0]).toBeCloseTo(120, 4);
      expect(chassisLive?.positionMm[1]).toBeCloseTo(50, 4);
      expect(chassisLive?.positionMm[2]).toBeCloseTo(-30, 4);
      expect(chassisLive?.orientation[2]).toBeCloseTo(qz90, 4);
      expect(chassisLive?.orientation[3]).toBeCloseTo(qz90, 4);

      const childLive = scene.liveWorldPose('payload-1');
      expect(childLive?.positionMm[0]).toBeCloseTo(100, 4);
      expect(childLive?.positionMm[1]).toBeCloseTo(50, 4);
      expect(childLive?.positionMm[2]).toBeCloseTo(-30, 4);
      expect(childLive?.orientation[2]).toBeCloseTo(qz90, 4);
      expect(childLive?.orientation[3]).toBeCloseTo(qz90, 4);
    } finally {
      scene.dispose();
    }
  });
});

describe('RenderScene.instanceBoundingBox', () => {
  it('excludes mounted child instances from the parent instance bounding box', () => {
    const scene = new RenderScene(vi.fn());

    try {
      scene.place(
        makePlacement('probe-1', { pose: { positionMm: [0, 0, 0], orientation: IDENTITY } }),
      );
      scene.place(
        makePlacement('board-1', {
          mount: {
            child: 'board-1',
            parent: { instance: 'probe-1' },
            localPose: { positionMm: [0, 80, 100], orientation: IDENTITY },
          },
        }),
      );

      const probeRoot = scene.instance('probe-1')!;
      probeRoot.add(new Mesh(new BoxGeometry(10, 8, 12), new MeshBasicMaterial()));

      const boardRoot = scene.instance('board-1')!;
      boardRoot.add(new Mesh(new BoxGeometry(50, 2, 22), new MeshBasicMaterial()));

      const probeBox = scene.instanceBoundingBox('probe-1');
      expect(probeBox.min.x).toBeCloseTo(-5, 4);
      expect(probeBox.max.x).toBeCloseTo(5, 4);
      expect(probeBox.min.y).toBeCloseTo(-4, 4);
      expect(probeBox.max.y).toBeCloseTo(4, 4);
      expect(probeBox.min.z).toBeCloseTo(-6, 4);
      expect(probeBox.max.z).toBeCloseTo(6, 4);

      const boardBox = scene.instanceBoundingBox('board-1');
      expect(boardBox.min.x).toBeCloseTo(-25, 4);
      expect(boardBox.max.x).toBeCloseTo(25, 4);
      expect(boardBox.min.y).toBeCloseTo(79, 4);
      expect(boardBox.max.y).toBeCloseTo(81, 4);
      expect(boardBox.min.z).toBeCloseTo(89, 4);
      expect(boardBox.max.z).toBeCloseTo(111, 4);
    } finally {
      scene.dispose();
    }
  });
});

describe('RenderScene.addMesh raster textures', () => {
  it('binds uv attribute and DataTexture for gray and rgba textures', () => {
    const scene = new RenderScene(vi.fn());
    const verticesMm = [
      [-10, 0, -10],
      [10, 0, -10],
      [10, 0, 10],
      [-10, 0, 10],
    ] as const;
    const uvs = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ] as const;

    scene.addMesh('track-gray', {
      id: 'quad-gray',
      verticesMm,
      triangles: [0, 1, 2, 0, 2, 3],
      color: '#ffffff',
      uvs,
      texture: { width: 2, height: 1, format: 'gray', data: new Uint8Array([255, 0]) },
    });

    scene.addMesh('track-rgba', {
      id: 'quad-rgba',
      verticesMm,
      triangles: [0, 1, 2, 0, 2, 3],
      color: '#ffffff',
      uvs,
      texture: { width: 1, height: 1, format: 'rgba', data: new Uint8Array([10, 20, 30, 255]) },
    });

    const grayMesh = scene.instance('track-gray')!.children[0]!.children[0]! as Mesh;
    expect(grayMesh.geometry.getAttribute('uv')).toBeDefined();
    const grayMat = grayMesh.material as MeshStandardMaterial;
    expect(grayMat.map).toBeInstanceOf(DataTexture);
    expect(grayMat.flatShading).toBe(false);
    const grayTex = grayMat.map as DataTexture;
    expect(grayTex.flipY).toBe(false);
    expect(grayTex.colorSpace).toBe(SRGBColorSpace);
    expect(grayTex.format).toBe(RGBAFormat);
    expect(grayTex.image.data).toEqual(new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]));

    const rgbaMesh = scene.instance('track-rgba')!.children[0]!.children[0]! as Mesh;
    const rgbaTex = (rgbaMesh.material as MeshStandardMaterial).map as DataTexture;
    expect(rgbaTex.image.data).toEqual(new Uint8Array([10, 20, 30, 255]));

    scene.dispose();
  });

  it('supports runtime updateTexture in place and on dimension change', () => {
    const scene = new RenderScene(vi.fn());
    const verticesMm = [
      [-10, 0, -10],
      [10, 0, -10],
      [10, 0, 10],
      [-10, 0, 10],
    ] as const;
    const uvs = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ] as const;

    const handle = scene.addMesh('oled', {
      id: 'screen',
      verticesMm,
      triangles: [0, 1, 2, 0, 2, 3],
      color: '#ffffff',
      uvs,
      texture: { width: 2, height: 1, format: 'gray', data: new Uint8Array([0, 0]) },
    });

    const mesh = scene.instance('oled')!.children[0]!.children[0]! as Mesh;
    const mat = mesh.material as MeshStandardMaterial;
    const firstTex = mat.map as DataTexture;

    handle.updateTexture?.({
      width: 2,
      height: 1,
      format: 'gray',
      data: new Uint8Array([255, 128]),
    });
    expect(mat.map).toBe(firstTex);
    expect(firstTex.image.data).toEqual(new Uint8Array([255, 255, 255, 255, 128, 128, 128, 255]));

    handle.updateTexture?.({
      width: 1,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([1, 2, 3, 255]),
    });
    expect(mat.map).not.toBe(firstTex);
    expect((mat.map as DataTexture).image.data).toEqual(new Uint8Array([1, 2, 3, 255]));

    scene.dispose();
  });
});

describe('RenderScene controls and unified LEDs', () => {
  it('binds controls, rotates knobs cleanly without spurious events on setValue, and excludes hit areas from bounding box', () => {
    const invalidate = vi.fn();
    const scene = new RenderScene(invalidate);
    const changes: { value: number; delta: number }[] = [];

    const knobHandle = scene.addControl('panel-1', {
      id: 'gain',
      kind: 'knob',
      body: 'base',
      node: 'knob-mesh',
      pose: { positionMm: [0, 5, 0], orientation: IDENTITY },
      radiusMm: 20,
      defaultValue: 0.5,
    });
    knobHandle.onDidChange((event) => changes.push(event));

    scene.addMesh('panel-1', {
      id: 'knob-mesh',
      body: 'base',
      verticesMm: [
        [-2, 0, -2],
        [2, 0, -2],
        [0, 6, 2],
      ],
      triangles: [0, 1, 2],
      color: '#cccccc',
    });

    const btnHandle = scene.addControl('panel-1', {
      id: 'push',
      kind: 'button',
      body: 'base',
      node: 'btn-mesh',
      travelMm: [0, -2, 0],
    });
    scene.addMesh('panel-1', {
      id: 'btn-mesh',
      body: 'base',
      verticesMm: [
        [10, 0, -2],
        [14, 0, -2],
        [12, 2, 2],
      ],
      triangles: [0, 1, 2],
      color: '#ff4444',
    });

    scene.place(
      makePlacement('panel-1', {
        bodies: [
          { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    const knobWrapper = scene.frame('panel-1', 'base')!.children[0]!;
    const pickedFromMesh = scene.pickControl(knobWrapper.children[0]!);
    expect(pickedFromMesh).toBeDefined();
    expect(pickedFromMesh?.value).toBe(0.5);

    // Programmatic setValue rotates visually without firing onDidChange
    knobHandle.setValue(1);
    expect(changes).toEqual([]);
    const rotatedEulerY = new Vector3(0, 0, 1).applyQuaternion(knobWrapper.quaternion);
    expect(rotatedEulerY.x).toBeLessThan(-0.5);

    // User change fires onDidChange
    const changed = pickedFromMesh!.applyUserValue(0);
    expect(changed).toBe(true);
    expect(changes).toEqual([{ value: 0, delta: -1 }]);

    // Hit sphere (radius 20mm) must not inflate instanceBoundingBox beyond 14mm mesh bounds
    const box = scene.instanceBoundingBox('panel-1');
    expect(box.max.y).toBeLessThan(10);

    // Button travel shifts node on press
    const btnWrapper = scene.frame('panel-1', 'base')!.children[1]!;
    const btnControl = scene.pickControl(btnWrapper.children[0]!)!;
    btnControl.applyUserValue(1);
    expect(btnWrapper.position.y).toBeCloseTo(-2, 5);
    btnHandle.setValue(0);
    expect(btnWrapper.position.y).toBeCloseTo(0, 5);

    scene.dispose();
  });

  it('drives bound LED emissive core, additive halo sprite, and excludes halos from pick and bounds', () => {
    const scene = new RenderScene(vi.fn());
    const verticesMm = [
      [-1, 0, -1],
      [1, 0, -1],
      [1, 1, 1],
    ] as const;

    scene.addMesh('board-1', {
      id: 'led-die',
      body: 'pcb',
      verticesMm,
      triangles: [0, 1, 2],
      color: '#22c55e',
    });

    const led = scene.addLed('board-1', {
      id: 'pwr',
      body: 'pcb',
      node: 'led-die',
      color: '#22c55e',
      radiusMm: 5,
      initialIntensity: 0,
    });

    scene.place(
      makePlacement('board-1', {
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    const pcb = scene.frame('board-1', 'pcb')!;
    const dieMesh = pcb.children[0]!.children[0]! as Mesh;
    const sprite = pcb.children.find((c): c is Sprite => c instanceof Sprite)!;
    expect(sprite).toBeDefined();
    expect(sprite.visible).toBe(false);
    expect((dieMesh.material as MeshStandardMaterial).emissiveIntensity).toBe(0);

    led.set(1, '#38bdf8');
    expect(sprite.visible).toBe(true);
    expect(sprite.material.color.getHexString()).toBe('38bdf8');
    expect(sprite.scale.x).toBeGreaterThan(8);
    expect((dieMesh.material as MeshStandardMaterial).emissiveIntensity).toBeGreaterThan(2);
    expect(scene.pick(sprite)).toBeUndefined();

    const bounds = scene.instanceBoundingBox('board-1');
    expect(bounds.max.x).toBeCloseTo(1, 4);

    scene.dispose();
  });

  it('positions node-bound LED halos in parent local coords on mounted child instances and only lights preset emissive dies', () => {
    const scene = new RenderScene(vi.fn());

    const chassisPlacement = makePlacement('chassis', {
      pose: { positionMm: [10, 34, -5], orientation: IDENTITY },
      bodies: [
        { id: 'frame', kind: 'dynamic', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
    });

    const led = scene.addLed('board', {
      id: 'led1',
      node: 'LED1',
      color: '#38bdf8',
      radiusMm: 4,
      initialIntensity: 0,
    });

    // Simulate a multi-primitive GLB LED node on board (e.g. metal pad + emissive die)
    const ledNode = new Group();
    ledNode.name = 'LED1';
    const padMat = new MeshStandardMaterial({
      color: '#d4af37',
      emissive: '#000000',
      emissiveIntensity: 0,
    });
    const dieMat = new MeshStandardMaterial({
      color: '#38bdf8',
      emissive: '#1d4ed8',
      emissiveIntensity: 1,
    });
    const padMesh = new Mesh(new BoxGeometry(1.6, 0.4, 0.8), padMat);
    const dieMesh = new Mesh(new BoxGeometry(0.8, 0.4, 0.8), dieMat);
    ledNode.add(padMesh, dieMesh);
    ledNode.position.set(17.78, 1.6, 2.41);
    scene.instance('board')!.add(ledNode);

    scene.place(chassisPlacement);
    scene.place(
      makePlacement('board', {
        mount: {
          child: 'board',
          parent: { instance: 'chassis', body: 'frame' },
          localPose: { positionMm: [-16, 65.5, 0], orientation: IDENTITY },
        },
      }),
    );

    const boardRoot = scene.instance('board')!;
    const sprite = boardRoot.children.find((c): c is Sprite => c instanceof Sprite)!;
    expect(sprite).toBeDefined();
    expect(sprite.position.x).toBeCloseTo(17.78, 3);
    expect(sprite.position.y).toBeCloseTo(1.6 + 0.5, 3);
    expect(sprite.position.z).toBeCloseTo(2.41, 3);

    led.set(1, '#38bdf8');
    expect(dieMat.emissiveIntensity).toBeGreaterThan(2);
    expect(padMat.emissiveIntensity).toBe(0);

    scene.dispose();
  });

  it('resolves slash-delimited GLB child paths and scales button travelMm under scale=1000 parents', () => {
    const scene = new RenderScene(vi.fn());
    const ctrl = scene.addControl('board', {
      kind: 'button',
      id: 'reset',
      body: 'pcb',
      node: 'KEY2/Part_KEY2_2',
      pose: { positionMm: [-14, 3.4, 2.1], orientation: IDENTITY },
      travelMm: [0, -0.75, 0],
      radiusMm: 3.6,
    });

    const glbRoot = new Group();
    glbRoot.scale.setScalar(1000);
    const key1 = new Group();
    key1.name = 'KEY1';
    const key1Cap = new Mesh(new BoxGeometry(0.002, 0.001, 0.002), new MeshBasicMaterial());
    key1Cap.name = 'Part_KEY2_2';
    key1.add(key1Cap);
    const key2 = new Group();
    key2.name = 'KEY2';
    const key2Cap = new Mesh(new BoxGeometry(0.002, 0.001, 0.002), new MeshBasicMaterial());
    key2Cap.name = 'Part_KEY2_2';
    key2Cap.position.set(0, 0.002, 0);
    key2.add(key2Cap);
    glbRoot.add(key1, key2);
    scene.instance('board')!.add(glbRoot);

    scene.place(
      makePlacement('board', {
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    const live = scene.pickControl(key2Cap);
    expect(live?.control.id).toBe('reset');
    expect(scene.pickControl(key1Cap)).toBeUndefined();

    live!.applyUserValue(1);
    expect(ctrl.value).toBe(1);
    expect(key2Cap.position.y).toBeCloseTo(0.002 - 0.00075, 6);
    expect(key1Cap.position.y).toBe(0);

    scene.dispose();
  });

  it('updates instance pose and mount in place without incrementing structureVersion', () => {
    const invalidate = vi.fn();
    const scene = new RenderScene(invalidate);

    scene.place(
      makePlacement('parent', {
        pose: { positionMm: [10, 0, 0], orientation: IDENTITY },
        bodies: [
          { id: 'base', kind: 'fixed', pose: { positionMm: [0, 5, 0], orientation: IDENTITY } },
        ],
      }),
    );
    scene.place(
      makePlacement('child', {
        pose: { positionMm: [1, 2, 3], orientation: IDENTITY },
        bodies: [
          { id: 'body', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    const versionAfterPlace = scene.structureVersion;
    invalidate.mockClear();

    scene.updatePlacement(
      makePlacement('child', {
        mount: {
          child: 'child',
          parent: { instance: 'parent', body: 'base' },
          localPose: { positionMm: [3, 4, 5], orientation: IDENTITY },
        },
        bodies: [
          { id: 'body', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    expect(scene.structureVersion).toBe(versionAfterPlace);
    expect(invalidate).toHaveBeenCalledOnce();
    const childRoot = scene.instance('child')!;
    expect(childRoot.parent).toBe(scene.frame('parent', 'base'));
    expect(childRoot.position.toArray()).toEqual([3, 4, 5]);

    scene.updatePlacement(
      makePlacement('child', {
        pose: { positionMm: [20, 30, 40], orientation: IDENTITY },
        bodies: [
          { id: 'body', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    expect(scene.structureVersion).toBe(versionAfterPlace);
    expect(childRoot.parent).toBe(scene.root);
    expect(childRoot.position.toArray()).toEqual([20, 30, 40]);

    scene.dispose();
  });

  it('detaches mounted children and disposes only removed instance emitters in removeInstance', () => {
    const scene = new RenderScene(vi.fn());

    scene.addMesh('parent', {
      id: 'parent-mesh',
      body: 'base',
      verticesMm: [
        [0, 0, 0],
        [10, 0, 0],
        [0, 10, 0],
      ],
      triangles: [0, 1, 2],
      color: '#cccccc',
    });
    const parentCtrl = scene.addControl('parent', {
      kind: 'button',
      id: 'btn',
      body: 'base',
      pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
      radiusMm: 2,
    });
    const parentOnChange = vi.fn();
    parentCtrl.onDidChange(parentOnChange);

    scene.addMesh('child', {
      id: 'child-mesh',
      body: 'pcb',
      verticesMm: [
        [0, 0, 0],
        [4, 0, 0],
        [0, 4, 0],
      ],
      triangles: [0, 1, 2],
      color: '#22c55e',
    });

    const parentPlacement = makePlacement('parent', {
      bodies: [
        { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
    });
    const childPlacement = makePlacement('child', {
      mount: {
        child: 'child',
        parent: { instance: 'parent', body: 'base' },
        localPose: { positionMm: [5, 6, 7], orientation: IDENTITY },
      },
      bodies: [
        { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
    });
    scene.place(parentPlacement);
    scene.place(childPlacement);

    const childRoot = scene.instance('child')!;
    const childPcb = scene.frame('child', 'pcb')!;
    const childMesh = childPcb.children[0]!.children[0]! as Mesh;
    const childGeoDispose = vi.spyOn(childMesh.geometry, 'dispose');
    const childMatDispose = vi.spyOn(childMesh.material as MeshStandardMaterial, 'dispose');

    const versionBeforeRemove = scene.structureVersion;
    scene.removeInstance('parent');

    expect(scene.structureVersion).toBe(versionBeforeRemove + 1);
    expect(scene.instance('parent')).toBeUndefined();
    expect(scene.instance('child')).toBe(childRoot);
    expect(childRoot.parent).toBe(scene.root);
    expect(childGeoDispose).not.toHaveBeenCalled();
    expect(childMatDispose).not.toHaveBeenCalled();

    // Parent emitter is disposed while child remains alive for reattachment to rebuilt parent.
    scene.place(parentPlacement);
    scene.updatePlacement(childPlacement);
    expect(childRoot.parent).toBe(scene.frame('parent', 'base'));
    expect(parentOnChange).not.toHaveBeenCalled();

    scene.dispose();
  });

  it('caches parsed GLB templates across instances and protects shared geometry during removeInstance', async () => {
    const glbBytes = makeMinimalGlb();
    const parseSpy = vi.spyOn(GLTFLoader.prototype, 'parseAsync');
    const scene = new RenderScene(vi.fn());
    try {
      const handleA = await scene.loadGlb(
        'glb-a',
        { id: 'mesh', body: 'pcb', src: 'assets/box.glb' },
        glbBytes,
      );
      const handleB = await scene.loadGlb(
        'glb-b',
        { id: 'mesh', body: 'pcb', src: 'assets/box.glb' },
        glbBytes,
      );
      expect(parseSpy).toHaveBeenCalledTimes(1);

      scene.place(
        makePlacement('glb-a', {
          bodies: [
            { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
          ],
        }),
      );
      scene.place(
        makePlacement('glb-b', {
          bodies: [
            { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
          ],
        }),
      );

      let meshA: Mesh | undefined;
      scene.instance('glb-a')!.traverse((obj) => {
        if (obj instanceof Mesh) meshA = obj;
      });
      let meshB: Mesh | undefined;
      scene.instance('glb-b')!.traverse((obj) => {
        if (obj instanceof Mesh) meshB = obj;
      });
      expect(meshA).toBeDefined();
      expect(meshB).toBeDefined();
      expect(meshA!.geometry).toBe(meshB!.geometry);
      expect(meshA!.material).not.toBe(meshB!.material);

      handleA.setEmissive(3.2, 'BoxNode');
      expect((meshA!.material as MeshStandardMaterial).emissiveIntensity).toBeCloseTo(3.2);
      expect((meshB!.material as MeshStandardMaterial).emissiveIntensity).not.toBeCloseTo(3.2);

      const sharedGeoDispose = vi.spyOn(meshB!.geometry, 'dispose');
      const matADispose = vi.spyOn(meshA!.material as MeshStandardMaterial, 'dispose');
      scene.removeInstance('glb-a');
      expect(matADispose).toHaveBeenCalledOnce();
      expect(sharedGeoDispose).not.toHaveBeenCalled();

      handleB.setEmissive(1.5, 'BoxNode');
      expect((meshB!.material as MeshStandardMaterial).emissiveIntensity).toBeCloseTo(1.5);
    } finally {
      scene.dispose();
      parseSpy.mockRestore();
    }
  });
});

describe('RenderScene screens', () => {
  it('builds standalone quad screens, supports present, presentRect, setBrightness, clear, and pickScreen', () => {
    const invalidate = vi.fn();
    const scene = new RenderScene(invalidate);
    const screenListEvents = vi.fn();
    scene.onDidChangeScreens(screenListEvents);

    const handle = scene.addScreen('inst-1', {
      id: 'oled',
      label: '状态屏',
      body: 'base',
      pose: { positionMm: [0, 10, 0], orientation: IDENTITY },
      sizeMm: [40, 20],
      width: 4,
      height: 2,
      backgroundColor: '#102030',
      initialFrame: {
        width: 4,
        height: 2,
        format: 'gray',
        data: new Uint8Array([0, 64, 128, 255, 10, 20, 30, 40]),
      },
    });

    scene.place(
      makePlacement('inst-1', {
        bodies: [
          { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    expect(screenListEvents).toHaveBeenCalledTimes(1);
    expect(scene.screens()).toHaveLength(1);
    const live = scene.screen('inst-1', 'oled')!;
    expect(live).toBeDefined();
    expect(live.hasFrame).toBe(true);
    expect(live.width).toBe(4);
    expect(live.height).toBe(2);
    expect(live.brightness).toBe(1);
    expect(Array.from(live.rgba.slice(0, 8))).toEqual([0, 0, 0, 255, 64, 64, 64, 255]);

    const bodyGroup = scene.frame('inst-1', 'base')!;
    const quadMesh = bodyGroup.children.find(
      (child) => child instanceof Mesh && child.userData.view3dScreenId === 'oled',
    ) as Mesh;
    expect(quadMesh).toBeDefined();
    expect(scene.pickScreen(quadMesh)).toBe(live);

    const mat = quadMesh.material as MeshStandardMaterial;
    const firstTex = mat.map as DataTexture;
    expect(firstTex.magFilter).toBe(NearestFilter);
    expect(firstTex.minFilter).toBe(NearestFilter);
    expect(mat.emissiveMap).toBe(firstTex);
    expect(mat.emissiveIntensity).toBe(1);

    const updates = vi.fn();
    live.onDidUpdate(updates);

    handle.presentRect(1, 0, {
      width: 2,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
    });
    expect(updates).toHaveBeenCalledTimes(1);
    expect(Array.from(live.rgba.slice(4, 12))).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);
    expect(mat.map).toBe(firstTex);

    expect(() =>
      handle.presentRect(3, 0, {
        width: 2,
        height: 1,
        format: 'rgba',
        data: new Uint8Array(8),
      }),
    ).toThrow('out of bounds');

    handle.setBrightness(0.25);
    expect(live.brightness).toBe(0.25);
    expect(mat.emissiveIntensity).toBe(0.25);

    handle.present({
      width: 2,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]),
    });
    expect(live.width).toBe(2);
    expect(live.height).toBe(1);
    expect(mat.map).not.toBe(firstTex);
    expect(mat.emissiveMap).toBe(mat.map);

    handle.clear();
    expect(live.hasFrame).toBe(false);
    expect(Array.from(live.rgba)).toEqual([0x10, 0x20, 0x30, 255, 0x10, 0x20, 0x30, 255]);

    scene.removeInstance('inst-1');
    expect(scene.screens()).toHaveLength(0);
    expect(screenListEvents).toHaveBeenCalledTimes(2);
    scene.dispose();
  });

  it('binds addScreen to addMesh and GLB nodes with UV coordinates', async () => {
    const scene = new RenderScene(vi.fn());

    scene.addMesh('inst-mesh', {
      id: 'panel',
      verticesMm: [
        [-10, 0, -5],
        [10, 0, -5],
        [10, 0, 5],
        [-10, 0, 5],
      ],
      triangles: [0, 3, 2, 0, 2, 1],
      uvs: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      color: '#ffffff',
    });
    const meshScreenHandle = scene.addScreen('inst-mesh', {
      id: 'panel-screen',
      node: 'panel',
      width: 2,
      height: 1,
    });
    scene.place(makePlacement('inst-mesh'));

    const panelGroup = scene.instance('inst-mesh')!.children[0]!;
    const panelMesh = panelGroup.children[0] as Mesh;
    expect(scene.pickScreen(panelMesh)).toBe(scene.screen('inst-mesh', 'panel-screen'));
    meshScreenHandle.present({
      width: 2,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([9, 8, 7, 255, 6, 5, 4, 255]),
    });
    expect(Array.from(scene.screen('inst-mesh', 'panel-screen')!.rgba)).toEqual([
      9, 8, 7, 255, 6, 5, 4, 255,
    ]);

    const parseSpy = vi.spyOn(GLTFLoader.prototype, 'parseAsync').mockImplementation(async () => {
      const root = new Group();
      const geo = new BoxGeometry(1, 1, 1);
      const child = new Mesh(geo, new MeshStandardMaterial({ color: '#888888' }));
      child.name = 'LCD_Glass';
      root.add(child);
      return { scene: root } as Awaited<ReturnType<GLTFLoader['parseAsync']>>;
    });
    try {
      const glbBytes = makeMinimalGlb();
      glbBytes[glbBytes.length - 1] = 0x3f;
      await scene.loadGlb('inst-glb', { id: 'chassis', src: 'chassis.glb' }, glbBytes);
      const glbScreen = scene.addScreen('inst-glb', {
        id: 'glb-screen',
        node: 'chassis/LCD_Glass',
        width: 2,
        height: 2,
      });
      scene.place(makePlacement('inst-glb'));
      const lcdNode = scene.instance('inst-glb')!.getObjectByName('LCD_Glass') as Mesh;
      expect(scene.pickScreen(lcdNode)).toBe(scene.screen('inst-glb', 'glb-screen'));
      glbScreen.setBrightness(0);
      expect((lcdNode.material as MeshStandardMaterial).emissiveIntensity).toBe(0);
    } finally {
      parseSpy.mockRestore();
      scene.dispose();
    }
  });

  it('hides initiallyActive=false bodies, toggles visibility via bodyFlags, and excludes hidden/touch meshes from bounds and ray picks', () => {
    const scene = new RenderScene(vi.fn());
    try {
      scene.addTouchSurface('inst', {
        id: 'pad',
        body: 'board',
        pose: { positionMm: [0, 5.1, 0], orientation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
        sizeMm: [100, 100],
      });
      scene.place(
        makePlacement('inst', {
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
          bodies: [
            { id: 'board', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
            {
              id: 'stone',
              kind: 'dynamic',
              pose: { positionMm: [200, 0, 0], orientation: IDENTITY },
              massKg: 0.1,
              initiallyActive: false,
            },
          ],
        }),
      );
      scene
        .frame('inst', 'board')!
        .add(new Mesh(new BoxGeometry(10, 10, 10), new MeshBasicMaterial()));
      scene
        .frame('inst', 'stone')!
        .add(new Mesh(new BoxGeometry(20, 20, 20), new MeshBasicMaterial()));

      expect(scene.frame('inst', 'board')!.visible).toBe(true);
      expect(scene.frame('inst', 'stone')!.visible).toBe(false);

      // Bounding box and OBBs only include visible board ([-5..5]) and exclude hidden stone ([190..210]) and 100x100 touch surface
      const box = scene.instanceBoundingBox('inst');
      expect(box.min.x).toBeCloseTo(-5, 4);
      expect(box.max.x).toBeCloseTo(5, 4);
      expect(scene.instancePartObbs('inst')).toHaveLength(1);

      // Apply pose frame making stone visible
      scene.applyBodyPoses(
        {
          bodyPoses: new Float32Array([0, 0, 0, ...IDENTITY, 40, 0, 0, ...IDENTITY]),
          bodyFlags: new Uint8Array([
            PHYSICS_BODY_FLAG_VISIBLE,
            PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS,
          ]),
        },
        [
          { instanceId: 'inst', bodyId: 'board' },
          { instanceId: 'inst', bodyId: 'stone' },
        ],
      );
      expect(scene.frame('inst', 'stone')!.visible).toBe(true);
      const boxWithStone = scene.instanceBoundingBox('inst');
      expect(boxWithStone.max.x).toBeCloseTo(50, 4);
      expect(scene.instancePartObbs('inst')).toHaveLength(2);

      // Hide stone again via bodyFlags
      scene.applyBodyPoses(
        {
          bodyPoses: new Float32Array([0, 0, 0, ...IDENTITY, 40, 0, 0, ...IDENTITY]),
          bodyFlags: new Uint8Array([PHYSICS_BODY_FLAG_VISIBLE, 0]),
        },
        [
          { instanceId: 'inst', bodyId: 'board' },
          { instanceId: 'inst', bodyId: 'stone' },
        ],
      );
      expect(scene.frame('inst', 'stone')!.visible).toBe(false);
    } finally {
      scene.dispose();
    }
  });

  it('picks and projects View3DTouchSurface with screen-aligned UV, occlusion tolerance, backface rejection, and drag clamping', () => {
    const scene = new RenderScene(vi.fn());
    try {
      const received: Array<{
        phase: string;
        u: number;
        v: number;
        localPointMm: readonly number[];
        instancePointMm: readonly number[];
      }> = [];
      const handle = scene.addTouchSurface('inst', {
        id: 'touch',
        body: 'panel',
        pose: { positionMm: [10, 0, 5], orientation: IDENTITY },
        sizeMm: [40, 20],
        trackMove: true,
      });
      handle.onDidTouch((e) => received.push(e));

      scene.place(
        makePlacement('inst', {
          pose: { positionMm: [100, 0, 0], orientation: IDENTITY },
          bodies: [
            {
              id: 'panel',
              kind: 'dynamic',
              pose: { positionMm: [0, 20, 0], orientation: IDENTITY },
              massKg: 1,
            },
          ],
        }),
      );
      // Coplanar visual board behind touch (front face at z = 5.2 mm, within 0.5 mm tolerance? Wait:
      // touch plane is at z = 5 mm, occluder center z = 5.2 - halfDepth 0.1 -> front face at 5.3? Let's place visual board behind at z = 4.9 -> front at z = 5.2 (0.2 mm in front of touch plane!).
      const panelVisual = new Mesh(new BoxGeometry(40, 20, 0.4), new MeshBasicMaterial());
      panelVisual.position.set(10, 0, 5.0); // front face at z = 5.2 mm (0.2 mm closer than touch plane at z = 5.0 mm -> within 0.5 mm tolerance!)
      scene.frame('inst', 'panel')!.add(panelVisual);

      const raycaster = new Raycaster();
      // Top-left corner of touch plane in world:
      // instance [100,0,0] + panel [0,20,0] + touch [10,0,5] = [110, 20, 5], top-left = (-20, +10, 0) => [90, 30, 5]
      // Wait move inside by 1 mm -> [91, 29, 5] => u = 1/40 = 0.025, v = 1/20 = 0.05
      raycaster.set(new Vector3(91, 29, 50), new Vector3(0, 0, -1));
      const hitTopLeft = scene.pickTouchSurface(raycaster);
      expect(hitTopLeft).toBeDefined();
      expect(hitTopLeft!.coords.u).toBeCloseTo(0.025, 3);
      expect(hitTopLeft!.coords.v).toBeCloseTo(0.05, 3);
      expect(hitTopLeft!.coords.localPointMm[0]).toBeCloseTo(-19, 2);
      expect(hitTopLeft!.coords.localPointMm[1]).toBeCloseTo(9, 2);
      expect(hitTopLeft!.coords.localPointMm[2]).toBeCloseTo(0, 4);
      expect(hitTopLeft!.coords.instancePointMm[0]).toBeCloseTo(-9, 2);
      expect(hitTopLeft!.coords.instancePointMm[1]).toBeCloseTo(29, 2);
      expect(hitTopLeft!.coords.instancePointMm[2]).toBeCloseTo(5, 2);

      // Backface ray (+Z from behind) must miss (FrontSide)
      raycaster.set(new Vector3(110, 20, -20), new Vector3(0, 0, 1));
      expect(scene.pickTouchSurface(raycaster)).toBeUndefined();

      // Add a blocker 2 mm in front of the touch plane (front face at z = 8 mm > 0.5 mm in front of z = 5 mm) -> occluded!
      const blocker = new Mesh(new BoxGeometry(10, 10, 2), new MeshBasicMaterial());
      blocker.position.set(10, 0, 7);
      scene.frame('inst', 'panel')!.add(blocker);
      raycaster.set(new Vector3(110, 20, 50), new Vector3(0, 0, -1));
      expect(scene.pickTouchSurface(raycaster)).toBeUndefined();

      // Moving ray far outside touch bounds clamps cleanly via projectTouchSurface
      raycaster.set(new Vector3(200, -100, 50), new Vector3(0, 0, -1));
      const clamped = scene.projectTouchSurface(hitTopLeft!.surface, raycaster);
      expect(clamped).toBeDefined();
      expect(clamped!.u).toBe(1);
      expect(clamped!.v).toBe(1);
      expect(clamped!.localPointMm).toEqual([20, -10, 0]);
      expect(clamped!.instancePointMm[0]).toBeCloseTo(30, 3);
      expect(clamped!.instancePointMm[1]).toBeCloseTo(10, 3);
      expect(clamped!.instancePointMm[2]).toBeCloseTo(5, 3);

      // If parent body is hidden via bodyFlags, pickTouchSurface and projectTouchSurface return undefined
      scene.applyBodyPoses(
        {
          bodyPoses: new Float32Array([100, 20, 0, ...IDENTITY]),
          bodyFlags: new Uint8Array([0]),
        },
        [{ instanceId: 'inst', bodyId: 'panel' }],
      );
      raycaster.set(new Vector3(91, 29, 50), new Vector3(0, 0, -1));
      expect(scene.pickTouchSurface(raycaster)).toBeUndefined();
      expect(scene.projectTouchSurface(hitTopLeft!.surface, raycaster)).toBeUndefined();

      // Emitter check
      hitTopLeft!.surface.emit({ phase: 'down', ...hitTopLeft!.coords });
      expect(received).toHaveLength(1);
      expect(received[0]!.phase).toBe('down');
    } finally {
      scene.dispose();
    }
  });

  it('projects node-bound and GLB touch surfaces using the bound mesh geometry and UV bounds', async () => {
    const scene = new RenderScene(vi.fn());
    try {
      scene.addMesh('inst', {
        id: 'panel-node',
        body: 'panel',
        pose: { positionMm: [10, 0, 5], orientation: IDENTITY },
        verticesMm: [
          [-40, 20, 0],
          [40, 20, 0],
          [40, -20, 0],
          [-40, -20, 0],
        ],
        uvs: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
        triangles: [0, 3, 2, 0, 2, 1],
        color: '#888888',
      });
      scene.addTouchSurface('inst', { id: 'node-grid', body: 'panel', node: 'panel-node' });
      scene.place(
        makePlacement('inst', {
          pose: { positionMm: [100, 0, 0], orientation: IDENTITY },
          bodies: [
            {
              id: 'panel',
              kind: 'dynamic',
              pose: { positionMm: [0, 20, 0], orientation: IDENTITY },
              massKg: 1,
            },
          ],
        }),
      );

      const raycaster = new Raycaster();
      // Node local [-30, 15, 0] => world [80, 35, 5], instance local [-20, 35, 5]
      raycaster.set(new Vector3(80, 35, 50), new Vector3(0, 0, -1));
      const down = scene.pickTouchSurface(raycaster);
      expect(down).toBeDefined();
      expect(down!.coords.u).toBeCloseTo(0.125, 5);
      expect(down!.coords.v).toBeCloseTo(0.125, 5);
      expect(down!.coords.localPointMm).toEqual([-30, 15, 0]);
      expect(down!.coords.instancePointMm[0]).toBeCloseTo(-20, 3);
      expect(down!.coords.instancePointMm[1]).toBeCloseTo(35, 3);
      expect(down!.coords.instancePointMm[2]).toBeCloseTo(5, 3);

      // Moving within the mesh matches the press/hit semantics exactly
      const inside = scene.projectTouchSurface(down!.surface, raycaster);
      expect(inside).toBeDefined();
      expect(inside!.u).toBeCloseTo(down!.coords.u, 5);
      expect(inside!.v).toBeCloseTo(down!.coords.v, 5);
      expect(inside!.localPointMm[0]).toBeCloseTo(-30, 3);
      expect(inside!.localPointMm[1]).toBeCloseTo(15, 3);
      expect(inside!.instancePointMm[0]).toBeCloseTo(-20, 3);
      expect(inside!.instancePointMm[1]).toBeCloseTo(35, 3);

      // Dragging far outside clamps against the actual 80x40 mm mesh bounds
      raycaster.set(new Vector3(400, -200, 50), new Vector3(0, 0, -1));
      const clamped = scene.projectTouchSurface(down!.surface, raycaster);
      expect(clamped).toBeDefined();
      expect(clamped!.u).toBe(1);
      expect(clamped!.v).toBe(1);
      expect(clamped!.localPointMm).toEqual([40, -20, 0]);
      expect(clamped!.instancePointMm[0]).toBeCloseTo(50, 3);
      expect(clamped!.instancePointMm[1]).toBeCloseTo(0, 3);
      expect(clamped!.instancePointMm[2]).toBeCloseTo(5, 3);
    } finally {
      scene.dispose();
    }

    const glbScene = new RenderScene(vi.fn());
    const parseSpy = vi.spyOn(GLTFLoader.prototype, 'parseAsync').mockImplementation(async () => {
      const root = new Group();
      const geometry = new BufferGeometry();
      // GLB geometry is authored in meters and scaled by 1000 into an 80x40 mm panel.
      geometry.setAttribute(
        'position',
        new Float32BufferAttribute(
          [-0.04, 0.02, 0, 0.04, 0.02, 0, 0.04, -0.02, 0, -0.04, -0.02, 0],
          3,
        ),
      );
      geometry.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      geometry.setIndex([0, 3, 2, 0, 2, 1]);
      geometry.computeVertexNormals();
      const panel = new Mesh(geometry, new MeshStandardMaterial({ color: '#888888' }));
      panel.name = 'TouchPanel';
      root.add(panel);
      return { scene: root } as Awaited<ReturnType<GLTFLoader['parseAsync']>>;
    });
    try {
      glbScene.addTouchSurface('inst', {
        id: 'glb-grid',
        body: 'board',
        node: 'chassis/TouchPanel',
      });
      const glbBytes = makeMinimalGlb();
      glbBytes[glbBytes.length - 1] = 0x3e;
      await glbScene.loadGlb(
        'inst',
        { id: 'chassis', body: 'board', src: 'chassis.glb' },
        glbBytes,
      );
      glbScene.place(
        makePlacement('inst', {
          pose: { positionMm: [100, 0, 0], orientation: IDENTITY },
          bodies: [
            { id: 'board', kind: 'fixed', pose: { positionMm: [0, 10, 0], orientation: IDENTITY } },
          ],
        }),
      );

      const raycaster = new Raycaster();
      // GLB mesh local [-0.03, 0.01, 0] => world [70, 20, 0], instance local [-30, 20, 0]
      raycaster.set(new Vector3(70, 20, 50), new Vector3(0, 0, -1));
      const down = glbScene.pickTouchSurface(raycaster);
      expect(down).toBeDefined();
      expect(down!.coords.u).toBeCloseTo(0.125, 5);
      expect(down!.coords.v).toBeCloseTo(0.25, 5);
      expect(down!.coords.localPointMm[0]).toBeCloseTo(-0.03, 5);
      expect(down!.coords.localPointMm[1]).toBeCloseTo(0.01, 5);
      expect(down!.coords.instancePointMm[0]).toBeCloseTo(-30, 3);
      expect(down!.coords.instancePointMm[1]).toBeCloseTo(20, 3);

      raycaster.set(new Vector3(500, -500, 50), new Vector3(0, 0, -1));
      const clamped = glbScene.projectTouchSurface(down!.surface, raycaster);
      expect(clamped).toBeDefined();
      expect(clamped!.u).toBe(1);
      expect(clamped!.v).toBe(1);
      expect(clamped!.localPointMm[0]).toBeCloseTo(0.04, 5);
      expect(clamped!.localPointMm[1]).toBeCloseTo(-0.02, 5);
      expect(clamped!.instancePointMm[0]).toBeCloseTo(40, 3);
      expect(clamped!.instancePointMm[1]).toBeCloseTo(-10, 3);
    } finally {
      parseSpy.mockRestore();
      glbScene.dispose();
    }
  });
});

function makeMinimalGlb(): Uint8Array {
  const jsonText = JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'BoxNode', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [
      {
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] },
        emissiveFactor: [0, 0, 1],
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  });
  const jsonRaw = new TextEncoder().encode(jsonText);
  const jsonPaddedLen = Math.ceil(jsonRaw.length / 4) * 4;
  const binLen = 36;
  const totalLen = 12 + 8 + jsonPaddedLen + 8 + binLen;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonPaddedLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonRaw, 20);
  out.fill(0x20, 20 + jsonRaw.length, 20 + jsonPaddedLen);
  const binOffset = 20 + jsonPaddedLen;
  view.setUint32(binOffset, binLen, true);
  view.setUint32(binOffset + 4, 0x004e4942, true);
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  out.set(new Uint8Array(positions.buffer), binOffset + 8);
  return out;
}
