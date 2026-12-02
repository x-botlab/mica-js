import { isDeviceId, isIntegrity, isSemVer } from '@mica-js/document/fused';
import type { DeviceLock, DeviceRegistry, DeviceResolutionQuery } from '@mica-js/document/fused';
import { compare, parse, satisfies, valid, validRange } from 'semver';
import { asPreparation, PreparationError, problem } from './diagnostics.js';
import { MICA_HOST_API_VERSION, satisfiesRange } from './package.js';

export interface DeviceReleaseCandidate {
  readonly lock: DeviceLock;
  /** The release's `engines.mica` range. */
  readonly engineRange: string;
}

/** Selects from the releases currently available from the registry. */
export function selectDeviceRelease(
  query: DeviceResolutionQuery,
  releases: Iterable<DeviceReleaseCandidate>,
): DeviceLock {
  const { id, range, hostApiVersion } = query;
  if (!isDeviceId(id) || !isSemVer(hostApiVersion) || valid(hostApiVersion) === null) {
    throw new PreparationError([
      problem(
        'package/invalid-resolution-query',
        'Expected a device ID and a full host API version.',
      ),
    ]);
  }
  if (range.trim() === '' || validRange(range) === null) {
    throw new PreparationError([
      problem(
        'package/invalid-version-range',
        `Invalid version range ${JSON.stringify(range)} for ${id}.`,
      ),
    ]);
  }

  let selected: DeviceLock | undefined;
  for (const { lock, engineRange } of releases) {
    if (
      lock.id !== id ||
      !isSemVer(lock.version) ||
      !satisfies(lock.version, range) ||
      !satisfiesRange(hostApiVersion, engineRange)
    ) {
      continue;
    }
    const order = selected === undefined ? 1 : compare(lock.version, selected.version);
    if (selected === undefined || order > 0 || (order === 0 && lock.version > selected.version)) {
      selected = lock;
    }
  }
  if (selected === undefined) {
    throw new PreparationError([
      problem(
        'package/no-matching-version',
        `No available ${id} matches ${range} on Mica API ${hostApiVersion}.`,
      ),
    ]);
  }
  return selected;
}

/** Selects a compatible update for a stable document lock. The caller still opens the exact lock. */
export async function resolveCompatibleDeviceLock(
  registry: DeviceRegistry,
  lock: DeviceLock,
  hostApiVersion: string = MICA_HOST_API_VERSION,
): Promise<DeviceLock> {
  if (registry.resolve === undefined) return lock;
  const pinned = parse(lock.version);
  if (pinned === null || pinned.prerelease.length !== 0) return lock;

  const range = `^${pinned.version}`;
  let selected: DeviceLock;
  try {
    selected = await registry.resolve({ id: lock.id, range, hostApiVersion });
  } catch (cause) {
    throw new PreparationError(asPreparation(cause, 'package/resolution-failed'));
  }
  if (
    selected?.id !== lock.id ||
    !isSemVer(selected.version) ||
    !satisfies(selected.version, range)
  ) {
    throw new PreparationError([
      problem(
        'package/invalid-resolution',
        `The registry did not return a release of ${lock.id} matching ${range}.`,
      ),
    ]);
  }
  if (
    !isIntegrity(selected.integrity) ||
    (selected.version === lock.version && selected.integrity !== lock.integrity)
  ) {
    throw new PreparationError([
      problem(
        'package/integrity-mismatch',
        `The registry returned an invalid release digest for ${lock.id}@${selected.version}.`,
      ),
    ]);
  }
  return selected.version === lock.version
    ? lock
    : { id: selected.id, version: selected.version, integrity: selected.integrity };
}
