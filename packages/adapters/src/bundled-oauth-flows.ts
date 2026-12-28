/**
 * The model library loads each sign-in flow, and its Amazon Bedrock API, through a
 * computed import, so that browser bundlers do not follow it into Node-only code. A
 * single-file service bundle has no such files beside it, and the import fails at
 * sign-in or at the first Bedrock reply. This registers them from static imports
 * instead. Only the desktop service bundles import this file; a source checkout keeps
 * the lazy imports.
 */
import { setBedrockProviderModule } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";

registerBunOAuthFlows();
setBedrockProviderModule(bedrockProviderModule);
