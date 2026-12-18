import type { ConnectionWire, FusedDocument, VoltageReference } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { verifyReferences } from './registration.js';
import type {
  View3DControl,
  View3DControlHandle,
  View3DLedHandle,
  View3DNodeHandle,
  View3DPlacement,
  View3DRenderScene,
  View3DScreenHandle,
  View3DTouchSurfaceHandle,
} from './types.js';

export interface Scene3DElectricalPinState {
  readonly instanceId: string;
  readonly pin: string;
  readonly voltage: number | null;
  readonly level: 'low' | 'high' | 'unknown';
  readonly status: 'valid' | 'floating';
}

export interface Scene3DElectricalFault {
  readonly code: string;
  readonly message: string;
  readonly instanceId?: string;
}

export interface Scene3DElectricalSnapshot {
  readonly simTimeMs: number;
  readonly pins: readonly Scene3DElectricalPinState[];
  readonly faults: readonly Scene3DElectricalFault[];
}

export interface Scene3DContactDiagnostic {
  readonly code: 'physics/contact-unresolved';
  readonly severity: 'error';
  readonly pointer: string;
  readonly message: string;
  readonly connectionId: string;
  readonly side: 'from' | 'to';
  readonly reason: 'unknown-contact' | 'mismatched-connector';
}

export type Scene3DElectricalAssemblyResult =
  | {
      readonly ok: true;
      readonly document: FusedDocument;
      readonly diagnostics: readonly [];
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly Scene3DContactDiagnostic[];
    };

export interface AssembleScene3DElectricalOptions {
  /** Optional ideal voltage references (e.g. host- or test-injected supply and ground rails). */
  readonly references?: readonly VoltageReference[];
}

/**
 * Translates a `.scene3d` document and its resolved `View3DPlacement` metadata into a
 * `@mica-js/document/fused` netlist document ready for `createHeadlessRuntime`.
 */
export function assembleScene3DElectrical(
  document: Scene3DDocument,
  placements: ReadonlyMap<string, View3DPlacement>,
  options?: AssembleScene3DElectricalOptions,
): Scene3DElectricalAssemblyResult {
  const dangling = verifyReferences(document, placements);
  if (dangling.length > 0) {
    const diagnostics: Scene3DContactDiagnostic[] = dangling.map((issue) => ({
      code: 'physics/contact-unresolved',
      severity: 'error',
      pointer: `/connections/${issue.index}/${issue.side}/${issue.reason === 'unknown-contact' ? 'contact' : 'connector'}`,
      message:
        issue.reason === 'unknown-contact'
          ? `Instance "${issue.endpoint.instance}" has no registered contact "${issue.endpoint.contact}".`
          : `Contact "${issue.endpoint.contact}" on instance "${issue.endpoint.instance}" does not belong to connector "${issue.endpoint.connector}".`,
      connectionId: issue.connection,
      side: issue.side,
      reason: issue.reason,
    }));
    return { ok: false, diagnostics };
  }

  const wires: ConnectionWire[] = [];
  for (const connection of document.connections) {
    const fromContact = placements
      .get(connection.from.instance)
      ?.contacts.find(({ id }) => id === connection.from.contact);
    const toContact = placements
      .get(connection.to.instance)
      ?.contacts.find(({ id }) => id === connection.to.contact);
    if (fromContact?.pinId === undefined || toContact?.pinId === undefined) continue;
    if (
      connection.from.instance === connection.to.instance &&
      fromContact.pinId === toContact.pinId
    ) {
      continue;
    }
    wires.push({
      id: connection.id,
      from: { kind: 'pin', instance: connection.from.instance, pin: fromContact.pinId },
      to: { kind: 'pin', instance: connection.to.instance, pin: toContact.pinId },
      bends: [],
    });
  }

  const references: VoltageReference[] = options?.references ? [...options.references] : [];
  const seenRefs = new Set<string>();
  for (const ref of references) {
    if (ref.target.kind === 'pin') {
      seenRefs.add(`${ref.target.instance}\u0000${ref.target.pin}\u0000${ref.voltage}`);
    }
  }
  let nextRefIndex = 1;
  const pushPinRef = (instance: string, pin: string, voltage: number) => {
    const key = `${instance}\u0000${pin}\u0000${voltage}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    references.push({
      id: `00000000-0000-4000-8000-${nextRefIndex.toString(16).padStart(12, '0')}`,
      target: { kind: 'pin', instance, pin },
      voltage,
    });
    nextRefIndex += 1;
  };
  for (const [instanceId, placement] of placements) {
    for (const contact of placement.contacts) {
      if (contact.voltage !== undefined && contact.pinId !== undefined) {
        pushPinRef(instanceId, contact.pinId, contact.voltage);
      }
    }
    for (const ref of placement.pinReferences ?? []) {
      pushPinRef(instanceId, ref.pinId, ref.voltage);
    }
  }

  const fused: FusedDocument = {
    version: 2,
    dependencies: document.dependencies,
    instances: document.instances.map((instance, index) => ({
      id: instance.id,
      device: instance.device,
      designator: `U${index + 1}`,
      placement: { x: 0, y: 0, rotation: 0 },
      ...(instance.properties === undefined ? {} : { properties: instance.properties }),
    })),
    nodes: [],
    wires,
    labels: [],
    references,
  };
  return { ok: true, document: fused, diagnostics: [] };
}

export interface HeadlessView3DRenderScene extends View3DRenderScene {
  readonly placements: ReadonlyMap<string, View3DPlacement>;
}

const NOOP_HANDLE: View3DNodeHandle = {
  setEmissive() {},
  updateTexture() {},
};

export const NOOP_LED_HANDLE: View3DLedHandle = {
  set() {},
};

export const NOOP_SCREEN_HANDLE: View3DScreenHandle = {
  present() {},
  presentRect() {},
  setBrightness() {},
  clear() {},
};

const NOOP_DISPOSABLE = { dispose() {} };
const NONE_CONTROL_EVENT: View3DControlHandle['onDidChange'] = () => NOOP_DISPOSABLE;
const NONE_TOUCH_EVENT: View3DTouchSurfaceHandle['onDidTouch'] = () => NOOP_DISPOSABLE;

export function createHeadlessTouchSurfaceHandle(): View3DTouchSurfaceHandle {
  return {
    onDidTouch: NONE_TOUCH_EVENT,
  };
}

export function createHeadlessControlHandle(control: View3DControl): View3DControlHandle {
  let value = control.defaultValue ?? 0;
  return {
    get value() {
      return value;
    },
    setValue(next) {
      if (Number.isFinite(next)) value = next;
    },
    onDidChange: NONE_CONTROL_EVENT,
  };
}

/**
 * Creates a headless `View3DRenderScene` that skips GPU/DOM asset parsing while recording
 * every instance's resolved `View3DPlacement` metadata.
 */
export function createHeadlessView3DRenderScene(): HeadlessView3DRenderScene {
  const placements = new Map<string, View3DPlacement>();
  return {
    placements,
    addMesh() {
      return NOOP_HANDLE;
    },
    loadGlb() {
      return Promise.resolve(NOOP_HANDLE);
    },
    addLed() {
      return NOOP_LED_HANDLE;
    },
    addControl(_instanceId, control) {
      return createHeadlessControlHandle(control);
    },
    addScreen() {
      return NOOP_SCREEN_HANDLE;
    },
    addTouchSurface() {
      return createHeadlessTouchSurfaceHandle();
    },
    place(placement) {
      placements.set(placement.instanceId, placement);
    },
    dispose() {
      placements.clear();
    },
  };
}
