import type {
  Scene3DContactEndpoint,
  Scene3DDocument,
  Scene3DInstance,
  Scene3DMount,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type { VerifiedPackage } from '../fused/package.js';
import type {
  View3DActuator,
  View3DBody,
  View3DConnector,
  View3DContact,
  View3DContext,
  View3DJoint,
  View3DNode,
  View3DPlacement,
  View3DRenderScene,
  View3DSampleRay,
  View3DSnapSurface,
} from './types.js';

export function createRegistration(
  scene: View3DRenderScene,
  instance: Scene3DInstance,
  mount: Scene3DMount | undefined,
  device: VerifiedPackage,
  props: View3DContext['props'],
) {
  const bodies = new Map<string, View3DBody>();
  const joints = new Map<string, View3DJoint>();
  const actuators = new Map<string, View3DActuator>();
  const connectors = new Map<string, View3DConnector>();
  const contacts = new Map<string, View3DContact>();
  const snapSurfaces = new Map<string, View3DSnapSurface>();
  const sampleRays = new Map<string, View3DSampleRay>();
  const nodes = new Map<string, View3DNode>();
  const pending: Promise<unknown>[] = [];
  let sealed = false;

  function add<T extends { readonly id: string }>(collection: Map<string, T>, input: T): T {
    requireOpen();
    if (typeof input.id !== 'string' || input.id.trim() === '' || collection.has(input.id)) {
      throw new Error(`Missing or duplicate declaration ID ${JSON.stringify(input.id)}`);
    }
    const snapshot = structuredClone(input);
    collection.set(snapshot.id, snapshot);
    return snapshot;
  }

  function requireOpen() {
    if (sealed) throw new Error('3D declarations must be registered during create(ctx)');
  }

  function registerNode<T extends View3DNode>(input: T): T {
    const node = add<View3DNode>(nodes, input);
    if (node.pose !== undefined) checkPose(node.pose);
    return node as T;
  }

  async function drain() {
    sealed = true;
    return Promise.allSettled(pending);
  }

  const context: View3DContext = {
    props,
    readAsset(path) {
      requireOpen();
      return device.read(path);
    },
    addBody(input) {
      const body = add(bodies, input);
      checkPose(body.pose);
      if (body.kind !== 'fixed' && body.kind !== 'dynamic')
        throw new Error(`Invalid body kind for ${body.id}`);
    },
    addJoint(input) {
      const joint = add(joints, input);
      checkPose(joint.localPose);
      if (joint.kind !== 'fixed' && joint.kind !== 'hinge')
        throw new Error(`Invalid joint kind for ${joint.id}`);
    },
    addActuator: (input) => {
      add(actuators, input);
    },
    addConnector(input) {
      const connector = add(connectors, input);
      checkPose(connector.pose);
      if (typeof connector.kind !== 'string' || connector.kind.trim() === '')
        throw new Error(`Connector ${connector.id} has an invalid kind`);
    },
    addContact(input) {
      const contact = add(contacts, input);
      if (
        !finiteTuple(contact.positionMm, 3) ||
        (contact.pinId !== undefined && typeof contact.pinId !== 'string') ||
        (contact.pinId !== undefined && !Object.hasOwn(device.manifest.pins ?? {}, contact.pinId))
      ) {
        throw new Error(
          `Contact ${contact.id} has an invalid position or undeclared pin ${contact.pinId}`,
        );
      }
    },
    addSnapSurface(input) {
      const surface = add(snapSurfaces, input);
      checkPose(surface.pose);
      if (!finiteTuple(surface.sizeMm, 2) || surface.sizeMm.some((size) => size <= 0)) {
        throw new Error(`Snap surface ${surface.id} must have positive dimensions`);
      }
    },
    addSampleRay(input) {
      const ray = add(sampleRays, input);
      checkPose(ray.pose);
      if (!Number.isFinite(ray.lengthMm) || ray.lengthMm <= 0)
        throw new Error(`Sample ray ${ray.id} must have positive length`);
    },
    addMesh(input) {
      const mesh = registerNode(input);
      if (
        mesh.verticesMm.some((point) => !finiteTuple(point, 3)) ||
        mesh.triangles.length === 0 ||
        mesh.triangles.length % 3 !== 0 ||
        mesh.triangles.some(
          (index) => !Number.isInteger(index) || index < 0 || index >= mesh.verticesMm.length,
        ) ||
        typeof mesh.color !== 'string' ||
        !/^#[0-9a-f]{6}$/i.test(mesh.color)
      ) {
        throw new Error(`Invalid mesh ${mesh.id}`);
      }
      return scene.addMesh(instance.id, mesh);
    },
    loadGlb(input) {
      const glb = registerNode(input);
      if (typeof glb.src !== 'string' || !glb.src.toLowerCase().endsWith('.glb'))
        throw new Error(`Node ${glb.id} must reference a package GLB file`);
      const work = device.read(glb.src).then((bytes) => scene.loadGlb(instance.id, glb, bytes));
      pending.push(work);
      // The factory can fail before awaiting this task. Drain it before disposing the scene.
      void work.catch(() => {});
      return work;
    },
  };

  return {
    context,
    drain,
    async finish(): Promise<View3DPlacement> {
      for (const result of await drain()) {
        if (result.status === 'rejected') throw result.reason;
      }
      for (const item of [
        ...connectors.values(),
        ...contacts.values(),
        ...snapSurfaces.values(),
        ...sampleRays.values(),
        ...nodes.values(),
      ]) {
        if (item.body !== undefined && !bodies.has(item.body))
          throw new Error(`${item.id} references unknown body ${item.body}`);
      }
      for (const contact of contacts.values()) {
        if (contact.connector === undefined) continue;
        const connector = connectors.get(contact.connector);
        if (connector === undefined)
          throw new Error(
            `Contact ${contact.id} references unknown connector ${contact.connector}`,
          );
        if (contact.body !== undefined && contact.body !== connector.body)
          throw new Error(`Contact ${contact.id} body must match connector ${connector.id}`);
      }
      for (const joint of joints.values()) {
        if (
          joint.parentBody === joint.childBody ||
          !bodies.has(joint.parentBody) ||
          !bodies.has(joint.childBody)
        )
          throw new Error(`Joint ${joint.id} needs two distinct registered bodies`);
      }
      for (const actuator of actuators.values()) {
        if (joints.get(actuator.joint)?.kind !== 'hinge')
          throw new Error(`Actuator ${actuator.id} must reference a registered hinge`);
      }
      return {
        instanceId: instance.id,
        pose: instance.pose,
        mount,
        bodies: [...bodies.values()],
        joints: [...joints.values()],
        actuators: [...actuators.values()],
        connectors: [...connectors.values()],
        contacts: [...contacts.values()],
        snapSurfaces: [...snapSurfaces.values()],
        sampleRays: [...sampleRays.values()],
      };
    },
  };
}

/** A persisted wire end whose contact or connector is no longer declared by its device. */
export interface View3DDanglingEndpoint {
  readonly connection: string;
  readonly index: number;
  readonly side: 'from' | 'to';
  readonly endpoint: Scene3DContactEndpoint;
  readonly reason: 'unknown-contact' | 'mismatched-connector';
}

export function verifyReferences(
  document: Scene3DDocument,
  placements: ReadonlyMap<string, View3DPlacement>,
): readonly View3DDanglingEndpoint[] {
  const dangling: View3DDanglingEndpoint[] = [];
  for (const [index, wire] of document.connections.entries()) {
    for (const side of ['from', 'to'] as const) {
      const endpoint = wire[side];
      const contact = placements
        .get(endpoint.instance)
        ?.contacts.find(({ id }) => id === endpoint.contact);
      if (contact === undefined) {
        dangling.push({ connection: wire.id, index, side, endpoint, reason: 'unknown-contact' });
      } else if (endpoint.connector !== undefined && contact.connector !== endpoint.connector) {
        dangling.push({
          connection: wire.id,
          index,
          side,
          endpoint,
          reason: 'mismatched-connector',
        });
      }
    }
  }
  return dangling;
}

function finiteTuple(tuple: readonly number[], count: number): boolean {
  return Array.isArray(tuple) && tuple.length === count && Array.from(tuple).every(Number.isFinite);
}

function checkPose(pose: Scene3DPose) {
  if (
    !finiteTuple(pose.positionMm, 3) ||
    !finiteTuple(pose.orientation, 4) ||
    Math.abs(Math.hypot(...pose.orientation) - 1) > 1e-6
  ) {
    throw new Error('Expected a finite position in millimetres and a unit quaternion');
  }
}
