import type { FusedDiagnostic } from './diagnostics';
import { forbidUnknownFields, isRecord, readStringField, report } from './read';
import { readPropertyValue } from './resource';
import { deviceIdProblem, integrityProblem, isMemberKey, isSemVer } from './rules';
import type { DeviceDependency } from './types/document';
import type { PropertyValue } from './types/property';

export function readDependencies(
  value: Record<string, unknown> | undefined,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): Record<string, DeviceDependency> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const dependencies: Record<string, DeviceDependency> = Object.create(null) as Record<
    string,
    DeviceDependency
  >;
  let failed = false;
  for (const [deviceId, raw] of Object.entries(value)) {
    const dependencyPath = [...path, deviceId];
    const idProblem = deviceIdProblem(deviceId);
    if (idProblem !== undefined) {
      report(
        diagnostics,
        'schema/invalid-value',
        `Dependency key ${JSON.stringify(deviceId)} ${idProblem}.`,
        dependencyPath,
      );
      failed = true;
      continue;
    }
    if (!isRecord(raw)) {
      report(diagnostics, 'schema/invalid-type', 'Dependency must be an object.', dependencyPath);
      failed = true;
      continue;
    }
    forbidUnknownFields(raw, ['version', 'integrity'], dependencyPath, diagnostics);
    const version = readStringField(raw, 'version', dependencyPath, diagnostics, true, {
      nonEmpty: true,
    });
    if (version !== undefined && !isSemVer(version)) {
      report(
        diagnostics,
        'schema/invalid-value',
        'Dependency "version" must be a full SemVer version.',
        [...dependencyPath, 'version'],
      );
      failed = true;
    }
    const integrity = readStringField(raw, 'integrity', dependencyPath, diagnostics, true, {
      nonEmpty: true,
    });
    const integrityIssue = integrity === undefined ? undefined : integrityProblem(integrity);
    if (integrityIssue !== undefined) {
      report(diagnostics, 'schema/invalid-value', `Dependency "integrity" ${integrityIssue}.`, [
        ...dependencyPath,
        'integrity',
      ]);
      failed = true;
    }
    if (version === undefined || integrity === undefined || integrityIssue !== undefined) {
      failed = true;
      continue;
    }
    dependencies[deviceId] = { version, integrity };
  }
  return failed ? undefined : dependencies;
}

export function readProperties(
  raw: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): Readonly<Record<string, PropertyValue>> | undefined {
  if (!isRecord(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "properties" must be an object.', path);
    return undefined;
  }
  const properties: Record<string, PropertyValue> = Object.create(null) as Record<
    string,
    PropertyValue
  >;
  let failed = false;
  for (const [key, value] of Object.entries(raw)) {
    const entryPath = [...path, key];
    if (!isMemberKey(key)) {
      report(
        diagnostics,
        'schema/invalid-value',
        `Property key ${JSON.stringify(key)} must match [A-Za-z][A-Za-z0-9]*.`,
        entryPath,
      );
      failed = true;
      continue;
    }
    const property = readPropertyValue(value, entryPath, diagnostics);
    if (property === undefined) {
      failed = true;
      continue;
    }
    properties[key] = property;
  }
  return failed ? undefined : properties;
}
