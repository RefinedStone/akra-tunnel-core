export const MCP_PROTOCOL_VERSION_KEY: "io.modelcontextprotocol/protocolVersion";
export const MCP_DISCOVERY_VERSION: "2026-07-28";
export interface McpDescriptor {
  info: { name: string; version: string };
  capabilities: Record<string, unknown>;
  instructions?: string;
}
export type McpRoute =
  | { kind: "legacy" }
  | { kind: "modern" }
  | { kind: "discovery"; result: Record<string, unknown> }
  | { kind: "error"; error: { code: number; message: string; data?: { supported: string[] } } };
export function continuationClientName(legacyName: string | undefined, metadata: unknown): string | undefined;
export function routeMcpRequest(method: string, metadata: unknown, descriptor: McpDescriptor): McpRoute;
type McpServerInfoKey = "io.modelcontextprotocol/serverInfo";
type McpResultMetadata<Meta> =
  (Meta extends Record<string, unknown> ? Omit<Meta, McpServerInfoKey> : {}) & Record<string, unknown> &
  { [Key in McpServerInfoKey]: McpDescriptor["info"] };
type McpPrivateCache = { ttlMs: 0; cacheScope: "private" };
type McpHostCache<T> = Pick<T, Extract<"ttlMs" | "cacheScope", keyof T>> &
  ("ttlMs" extends keyof T ? {} : { ttlMs?: never }) &
  ("cacheScope" extends keyof T ? {} : { cacheScope?: never });
type McpResultCache<T, Method extends string> =
  Method extends "tools/call" ? McpHostCache<T> :
  "tools/call" extends Method ? McpHostCache<T> | McpPrivateCache :
  McpPrivateCache;
// Distribute over host payload unions so their discriminants and extension fields survive.
type CompletedMcpResult<T extends Record<string, unknown>, Method extends string> =
  T extends unknown
    ? Omit<T, "resultType" | "_meta" | "ttlMs" | "cacheScope"> & {
      resultType: "complete";
      _meta: McpResultMetadata<"_meta" extends keyof T ? T["_meta"] : undefined>;
    } & McpResultCache<T, Method>
    : never;

/**
 * Decorate the JSON-RPC result of a matching modern MCP request.
 * A tool result with isError=true is still a JSON-RPC result; JSON-RPC errors
 * bypass this function. resultType: "complete" completes this MCP response,
 * not the host process or its output stream. Host fields (including running,
 * exitCode, isError, nextSeq and hasMore) are preserved without interpretation.
 * The top-level result and _meta objects are copied; nested payloads are shared
 * and are never modified. Only envelope fields are added/replaced: resultType,
 * serverInfo in _meta, and private-cache fields for methods other than tools/call.
 * Host payload and extension types survive while reserved envelope fields are replaced.
 * A literal tools/call retains host cache fields; other literals use 0/private.
 * A broad method string conservatively represents both possible cache outcomes.
 */
export function completeMcpResult<T extends Record<string, unknown>, Method extends string = string>(
  method: Method, result: T, info: McpDescriptor["info"]
): CompletedMcpResult<T, Method>;
