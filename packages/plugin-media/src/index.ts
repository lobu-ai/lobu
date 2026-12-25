/**
 * The media tools. No module here may name a Node builtin: the isolate agent
 * turn bundles this package, and `assertIsolateEligible` rejects a bundle that
 * does. The caller supplies the `filePort` that reads its workspace.
 */

export type { MediaFilePort, MediaFileResolution } from "./file-port";
export {
  createMediaPlugin,
  createMediaTools,
  type MediaPluginParams,
} from "./tools";
