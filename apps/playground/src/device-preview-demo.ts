import type { DeviceLock, DeviceRegistry, PackageFile } from '@mica-js/document/fused';
import {
  createDevicePreviewViewport,
  type DevicePreviewViewport,
} from '@mica-js/editor/device-preview';
import { DevicePreviewError, readDevicePreview } from '@mica-js/sdk/view3d';

interface Release {
  readonly directory: string;
  readonly label: string;
  readonly lock: DeviceLock;
  readonly files: Readonly<Record<string, PackageFile>>;
}

const model = document.querySelector<HTMLElement>('#model')!;
const select = document.querySelector<HTMLSelectElement>('#release')!;
const reset = document.querySelector<HTMLButtonElement>('#reset')!;
const status = document.querySelector<HTMLElement>('#status')!;
const base = `${import.meta.env.BASE_URL}components/scene-3d/`;
let controller: AbortController | undefined;
let viewport: DevicePreviewViewport | undefined;

async function fetchFile(url: string, signal?: AbortSignal) {
  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok)
    throw Object.assign(new Error(`${url} · HTTP ${response.status}`), { status: response.status });
  return response;
}

try {
  const releases: Release[] = await (await fetchFile(`${base}preview-catalog.json`)).json();
  for (const release of releases) {
    select.add(new Option(`${release.label} · ${release.lock.version}`, release.lock.integrity));
  }
  select.selectedIndex = releases.length - 1;
  select.addEventListener('change', () => void show());
  reset.addEventListener('click', () => viewport?.resetView());
  window.addEventListener('pagehide', () => controller?.abort());
  await show();

  async function show() {
    controller?.abort();
    const { signal } = (controller = new AbortController());
    const release = releases.find(({ lock }) => lock.integrity === select.value)!;
    reset.disabled = true;
    status.textContent = '正在读取预览…';
    const registry: DeviceRegistry = {
      async open(lock) {
        if (
          lock.id !== release.lock.id ||
          lock.version !== release.lock.version ||
          lock.integrity !== release.lock.integrity
        ) {
          throw new Error(`未收录发布 ${lock.id}@${lock.version}`);
        }
        return {
          lock: release.lock,
          files: release.files,
          async read(path) {
            const relative = path.split('/').map(encodeURIComponent).join('/');
            return new Uint8Array(
              await (
                await fetchFile(`${base}${release.directory}/${relative}`, signal)
              ).arrayBuffer(),
            );
          },
        };
      },
    };
    try {
      const bytes = await readDevicePreview(registry, release.lock);
      if (signal.aborted) return;
      if (bytes === undefined) {
        status.textContent = '该发布暂无预览。';
        return;
      }
      viewport = await createDevicePreviewViewport(model, bytes, { signal, label: release.label });
      reset.disabled = false;
      status.textContent = `${release.lock.id}@${release.lock.version} · ${(bytes.length / 1024).toFixed(1)} KiB`;
    } catch (error) {
      if (signal.aborted) return;
      status.textContent =
        error instanceof DevicePreviewError ? `预览已损坏 · ${error.message}` : String(error);
    }
  }
} catch (error) {
  status.textContent = String(error);
}
