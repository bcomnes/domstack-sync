export { createServer } from './lib/server.ts'
export { createLogger, logAccessUrls } from './lib/logger.ts'
export { parseOptions } from './lib/options.ts'
export { createDestinationClaimRegistry, DestinationConflictError } from './lib/destination-claims.ts'
export type { DestinationClaimEntry, DestinationClaimInfo } from './lib/destination-claims.ts'
export { createSessionRegistry } from './lib/session-registry.ts'
export type {
  SessionDetails,
  SessionInfo,
  SessionKind,
  SessionRegistration,
  SessionRegistry,
  SessionRegistryOptions,
  SessionState,
} from './lib/session-registry.ts'
export type { BsOptions, BsOptionsInput } from './lib/options.ts'
export type { AccessUrls, LoggerOptions, LoggerStreams } from './lib/logger.ts'
export type { BsInstance } from './lib/server.ts'
export type { ServerToClientMessage, ClientToServerMessage, BsMessage } from './lib/protocol.ts'
export type {
  BrowserSyncPluginApi,
  BrowserSyncPluginEntry,
  BrowserSyncPluginFunction,
  BrowserSyncPluginHooks,
  BrowserSyncPluginModule,
  BrowserSyncPluginPage,
  PluginMiddleware,
  PluginMiddlewareOptions,
  PluginServeFileOptions,
  PluginUiEvent,
  PluginUiEventMap,
} from './lib/plugin-types.ts'
