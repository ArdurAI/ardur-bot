/**
 * The model library loads each sign-in flow through a computed import, so that
 * browser bundlers do not follow it into Node-only code. A single-file service
 * bundle has no such files beside it, and the import fails at sign-in. This
 * registers the flows from static imports instead. Only the desktop service
 * bundles import this file; a source checkout keeps the lazy imports.
 */
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";

registerBunOAuthFlows();
