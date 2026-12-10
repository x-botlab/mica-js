import type {
  FusedInstance,
  InstanceViewLayout,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import {
  DeviceHtmlViewsPart,
  FloatingHtmlViewsPart,
  PanelResizer,
} from '../../workbench/parts/html-views';
import type { IWorkbenchUI } from './workbench-part';

export { PanelResizer };

export function HtmlViewsPart(props: {
  readonly ui: IWorkbenchUI;
  readonly instance: FusedInstance;
  readonly manifest: UnifiedDeviceManifest;
  readonly layout: InstanceViewLayout;
}) {
  const { ui, instance, manifest, layout } = props;
  const state = ui.workbench.getState();
  return (
    <DeviceHtmlViewsPart
      htmlViews={ui.htmlViews}
      instanceId={instance.id}
      views={manifest.view}
      layout={layout}
      running={state.mode === 'run' && !state.busy}
      aborted={ui.context.signal.aborted}
      ignoreUnavailableMode={() => {
        const selection = ui.workbench.getSelection();
        return (
          ui.workbench.getState().mode !== 'run' ||
          selection.length !== 1 ||
          selection[0]?.id !== instance.id
        );
      }}
      onChangeLayout={(next) => ui.changeViewLayout(instance.id, next)}
      onSetLocation={(viewId, location) =>
        ui.workbench.executeCommand('view.setLocation', {
          instanceId: instance.id,
          viewId,
          location,
        })
      }
      onError={ui.error}
      onOperationFailure={ui.failOperation}
    />
  );
}

export function FloatingViewsPart({ ui }: { readonly ui: IWorkbenchUI }) {
  return (
    <FloatingHtmlViewsPart
      htmlViews={ui.htmlViews}
      getInstanceLabel={(instanceId) =>
        ui.workbench.getDocument().instances.find((item) => item.id === instanceId)?.designator ??
        instanceId
      }
      getViewLayout={(instanceId) => ui.viewLayout(instanceId)}
      onChangeLayout={(instanceId, next) => ui.changeViewLayout(instanceId, next)}
      onSetLocation={(instanceId, viewId, location) =>
        ui.workbench.executeCommand('view.setLocation', {
          instanceId,
          viewId,
          location,
        })
      }
      onOperationFailure={ui.failOperation}
    />
  );
}
