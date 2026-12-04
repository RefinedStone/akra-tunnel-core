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
/**
 * Decorate the JSON-RPC result of a matching modern MCP request.
 * A tool result with isError=true is still a JSON-RPC result; JSON-RPC errors
 * bypass this function. resultType: "complete" completes this MCP response,
 * not the host process or its output stream. Host fields (including running,
 * exitCode, isError, nextSeq and hasMore) are preserved without interpretation.
 * The top-level result and _meta objects are copied; nested payloads are shared
 * and are never modified. Only envelope fields are added/replaced: resultType,
 * serverInfo in _meta, and private-cache fields for methods other than tools/call.
 * T retains the host's payload and extension field types.
 */
export function completeMcpResult<T extends Record<string, unknown>>(
  method: string, result: T, info: McpDescriptor["info"]
): T & { resultType: "complete"; _meta: Record<string, unknown>; ttlMs?: number; cacheScope?: "private" };
