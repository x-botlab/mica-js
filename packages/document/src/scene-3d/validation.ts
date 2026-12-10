import { hasOwn, toPointer } from '../fused/read';
import { sceneNameProblem } from './naming';
import type { Scene3DBodyRegistry, Scene3DDiagnostic, Scene3DDocument } from './types';

export function sceneDiagnostic(
  code: Scene3DDiagnostic['code'],
  path: readonly string[],
  message: string,
): Scene3DDiagnostic {
  return { severity: 'error', code, pointer: toPointer(path), message };
}

export function validateScene3D(
  document: Scene3DDocument,
  bodies?: Scene3DBodyRegistry,
): readonly Scene3DDiagnostic[] {
  const diagnostics: Scene3DDiagnostic[] = [];
  const report = (code: Scene3DDiagnostic['code'], path: readonly string[], message: string) => {
    diagnostics.push(sceneDiagnostic(code, path, message));
  };
  const ids = new Set<string>();
  const instanceIds = new Set(document.instances.map(({ id }) => id));
  const names = new Map<string, string>();
  const mounted = new Set<string>();
  const parents = new Map<string, { parent: string; index: number }[]>();

  document.mounts.forEach(({ child, parent }, index) => {
    const path = ['mounts', String(index)];
    if (mounted.has(child)) {
      report(
        'mount/multiple-parents',
        [...path, 'child'],
        `Instance "${child}" already has a mount.`,
      );
    }
    mounted.add(child);
    const childExists = instanceIds.has(child);
    const parentExists = instanceIds.has(parent.instance);
    if (!childExists) {
      report('mount/unknown-instance', [...path, 'child'], `Unknown mount child "${child}".`);
    }
    if (!parentExists) {
      report(
        'mount/unknown-instance',
        [...path, 'parent', 'instance'],
        `Unknown mount parent "${parent.instance}" for "${child}".`,
      );
    }
    if (childExists && parentExists) {
      const edge = { parent: parent.instance, index };
      const edges = parents.get(child);
      if (edges === undefined) parents.set(child, [edge]);
      else edges.push(edge);
    }
    if (bodies !== undefined && parentExists && parent.body !== undefined) {
      const registered = bodies.get(parent.instance);
      const bodyPath = [...path, 'parent', 'body'];
      if (registered === undefined) {
        report(
          'mount/bodies-unregistered',
          bodyPath,
          `Bodies have not been registered for parent "${parent.instance}" of "${child}".`,
        );
      } else if (!registered.has(parent.body)) {
        report(
          'mount/unknown-body',
          bodyPath,
          `Parent "${parent.instance}" of "${child}" has no body "${parent.body}".`,
        );
      }
    }
  });

  function checkId(id: string, path: readonly string[]): void {
    if (ids.has(id)) report('document/duplicate-id', path, `Duplicate scene ID "${id}".`);
    ids.add(id);
  }

  document.instances.forEach(({ id, device, pose, name }, index) => {
    const path = ['instances', String(index)];
    checkId(id, [...path, 'id']);
    if (name !== undefined) {
      const problem = sceneNameProblem(name);
      if (problem !== undefined) {
        report('instance/invalid-name', [...path, 'name'], `Instance "${id}" name ${problem}.`);
      } else {
        const owner = names.get(name);
        if (owner !== undefined) {
          report(
            'instance/duplicate-name',
            [...path, 'name'],
            `Instance "${id}" reuses name "${name}" from "${owner}".`,
          );
        } else {
          names.set(name, id);
        }
      }
    }
    if (!hasOwn(document.dependencies, device)) {
      report(
        'document/unlocked-device',
        [...path, 'device'],
        `Instance "${id}" refers to unlocked device "${device}".`,
      );
    }
    if (mounted.has(id) === (pose !== undefined)) {
      report(
        'mount/invalid-root-pose',
        [...path, 'pose'],
        `Instance "${id}" must have either a root pose or a mount.`,
      );
    }
  });

  document.connections.forEach(({ id, from, to }, index) => {
    const path = ['connections', String(index)];
    checkId(id, [...path, 'id']);
    for (const [key, endpoint] of [
      ['from', from],
      ['to', to],
    ] as const) {
      if (!instanceIds.has(endpoint.instance)) {
        report(
          'connection/unknown-endpoint',
          [...path, key, 'instance'],
          `Connection "${id}" refers to unknown instance "${endpoint.instance}".`,
        );
      }
    }
    if (from.instance === to.instance && from.contact === to.contact) {
      report(
        'connection/self-edge',
        [...path, 'to'],
        `Connection "${id}" joins a contact to itself.`,
      );
    }
  });

  document.paths?.forEach(({ id }, index) => {
    checkId(id, ['paths', String(index), 'id']);
  });

  // Traverse all edges, including additional parents in damaged documents, without recursing.
  const active = new Set<string>();
  const complete = new Set<string>();
  for (const id of parents.keys()) {
    if (complete.has(id)) continue;
    const stack = [{ id, next: 0 }];
    active.add(id);
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
      const edge = parents.get(frame.id)?.[frame.next];
      frame.next += 1;
      if (edge === undefined) {
        active.delete(frame.id);
        complete.add(frame.id);
        stack.pop();
      } else if (active.has(edge.parent)) {
        report(
          'mount/cycle',
          ['mounts', String(edge.index), 'parent', 'instance'],
          `Mount from "${frame.id}" to "${edge.parent}" closes a cycle.`,
        );
      } else if (!complete.has(edge.parent)) {
        active.add(edge.parent);
        stack.push({ id: edge.parent, next: 0 });
      }
    }
  }
  return diagnostics;
}
