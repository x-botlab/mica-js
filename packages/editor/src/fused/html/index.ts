/**
 * `@mica-js/editor/fused/html`: device HTML view environments of the fused editor (RFC 0023).
 */
export * from '../../workbench/html';
export { createHtmlViewRuntimeSource, htmlViewDeviceDeclaration } from './source';
export type {
  IHtmlViewDeviceDeclaration,
  IHtmlViewRuntimeSource,
  IHtmlViewSourceOptions,
} from './source';
