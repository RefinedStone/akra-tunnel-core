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
export function completeMcpResult<T extends Record<string, unknown>>(
  method: string, result: T, info: McpDescriptor["info"]
): T & { resultType: "complete"; _meta: Record<string, unknown>; ttlMs?: number; cacheScope?: "private" };
