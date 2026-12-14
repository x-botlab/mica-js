import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type { IContextKeyService } from './context';

export type WorkbenchMode = 'edit' | 'run';

export interface IWorkbenchStateBase {
  readonly mode: WorkbenchMode;
  readonly busy: boolean;
  readonly readOnly: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly activeContainer: string | undefined;
}

export interface IWorkbenchDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly instanceId?: string;
}

export interface IWorkbenchOperationFailure {
  /** Identifier of the UI operation, e.g. `simulation.start` or a toolbar contribution ID. */
  readonly operation: string;
  readonly code: string;
  readonly error: unknown;
}

export interface IWorkbenchCommand<P = void, R = void> {
  readonly params: P;
  readonly result: R;
}

/** Commands every workbench editor answers. Editors add their own keys on top. */
export interface WorkbenchCommandBase {
  'workbench.openContainer': IWorkbenchCommand<{ readonly id: string; readonly focus?: boolean }>;
  'workbench.closeContainer': IWorkbenchCommand;
  'document.undo': IWorkbenchCommand;
  'document.redo': IWorkbenchCommand;
  'document.save': IWorkbenchCommand;
}

export type WorkbenchCommandArgs<C extends { readonly params: unknown }> = [C['params']] extends [
  void,
]
  ? []
  : undefined extends C['params']
    ? [params?: C['params']]
    : [params: C['params']];

/** Host-facing surface shared by every editor; `TCommandMap` carries the editor commands. */
export interface IWorkbenchApi<
  TDocument,
  TState extends IWorkbenchStateBase,
  TCommandMap extends WorkbenchCommandBase,
> {
  readonly contextKeys: IContextKeyService;
  readonly onDidChangeContent: Event<TDocument>;
  readonly onDidChangeState: Event<TState>;
  readonly onDidReportDiagnostic: Event<IWorkbenchDiagnostic>;
  readonly onDidFailOperation: Event<IWorkbenchOperationFailure>;
  getDocument(): TDocument;
  getState(): TState;
  executeCommand<K extends keyof TCommandMap>(
    id: K,
    ...args: WorkbenchCommandArgs<TCommandMap[K] & { readonly params: unknown }>
  ): Promise<(TCommandMap[K] & { readonly result: unknown })['result']>;
}

export interface IWorkbenchExtensionContext<TWorkbench> {
  readonly workbench: TWorkbench;
  readonly contextKeys: IContextKeyService;
  readonly signal: AbortSignal;
}

export interface IWorkbenchViewContainer {
  readonly id: string;
  readonly title: string;
  readonly icon: string;
  readonly order?: number;
  readonly when?: string;
}

export interface IWorkbenchView<TContext> {
  readonly id: string;
  readonly containerId: string;
  readonly title: string;
  readonly order?: number;
  readonly when?: string;
  mount(element: HTMLElement, context: TContext): Disposable | Promise<Disposable>;
}

export interface IWorkbenchToolbarItem<TContext> {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly group?: string;
  readonly order?: number;
  readonly when?: string;
  readonly enablement?: string;
  execute(context: TContext): void | Promise<void>;
}

export interface IWorkbenchContributions<TContext> {
  readonly containers?: readonly IWorkbenchViewContainer[];
  readonly views?: readonly IWorkbenchView<TContext>[];
  readonly toolbar?: readonly IWorkbenchToolbarItem<TContext>[];
}
