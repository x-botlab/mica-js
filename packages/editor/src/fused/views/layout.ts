import type { InstanceViewLayout, UnifiedDeviceManifest } from '@mica-js/document/fused';
import { resolveViewLayout as resolveSharedViewLayout } from '../../workbench/parts/html-views';

export function resolveViewLayout(
  saved: InstanceViewLayout | undefined,
  manifest: UnifiedDeviceManifest,
  availableHeight: number,
): InstanceViewLayout {
  return resolveSharedViewLayout(saved, manifest.view, availableHeight);
}
