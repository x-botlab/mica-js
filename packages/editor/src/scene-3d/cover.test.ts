import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Scene, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { createCoverCamera } from './cover';

it.each([1200 / 630, 0.5])('centers visible content with padding at aspect %s', (aspect) => {
  const scene = new Scene();
  const assembly = new Group();
  assembly.position.set(4000, 30, -2000);
  assembly.rotation.y = Math.PI / 3;
  const board = new Mesh(new BoxGeometry(120, 10, 70));
  const wire = new Mesh(new BoxGeometry(2, 50, 2));
  wire.position.set(60, 25, 0);
  assembly.add(board, wire);
  const hit = new Mesh(new BoxGeometry(), new MeshBasicMaterial({ transparent: true, opacity: 0 }));
  const hidden = new Group();
  hidden.visible = false;
  hidden.add(new Mesh(new BoxGeometry()));
  scene.add(assembly, hit, hidden);

  const camera = createCoverCamera(scene, aspect);
  const projected = new Box3();
  for (const mesh of [board, wire]) {
    const positions = mesh.geometry.getAttribute('position');
    for (let i = 0; i < positions.count; i++) {
      const point = new Vector3().fromBufferAttribute(positions, i);
      projected.expandByPoint(mesh.localToWorld(point).project(camera));
    }
  }
  const center = projected.getCenter(new Vector3());
  expect(center.x).toBeCloseTo(0);
  expect(center.y).toBeCloseTo(0);
  expect(projected.min.z).toBeGreaterThan(-1);
  expect(projected.max.z).toBeLessThan(1);
  const extent = Math.max(projected.max.x, projected.max.y);
  expect(extent).toBeGreaterThan(0.8);
  expect(extent).toBeLessThan(0.95);
});
