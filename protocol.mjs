export const MCP_PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
export const MCP_DISCOVERY_VERSION = "2026-07-28";
const clientInfoKey = "io.modelcontextprotocol/clientInfo";
const serverInfoKey = "io.modelcontextprotocol/serverInfo";
const capabilityForMethod = new Map([
  ["tools/call", "tools"], ["tools/list", "tools"],
  ["resources/list", "resources"], ["resources/read", "resources"], ["resources/templates/list", "resources"],
]);
const privateCache = { ttlMs: 0, cacheScope: "private" };

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function continuationClientName(legacyName, metadata) {
  if (!isRecord(metadata) || !(MCP_PROTOCOL_VERSION_KEY in metadata)) return legacyName;
  const info = metadata[clientInfoKey];
  return isRecord(info) && typeof info.name === "string" ? info.name : undefined;
}

export function routeMcpRequest(method, metadata, descriptor) {
  const meta = isRecord(metadata) ? metadata : {};
  if (method !== "server/discover" && !(MCP_PROTOCOL_VERSION_KEY in meta)) return { kind: "legacy" };
  const version = meta[MCP_PROTOCOL_VERSION_KEY];
  if (typeof version !== "string" || !isRecord(meta["io.modelcontextprotocol/clientCapabilities"])) {
    return { kind: "error", error: { code: -32602, message: "MCP protocol version and client capabilities are required" } };
  }
  if (version !== MCP_DISCOVERY_VERSION) {
    return { kind: "error", error: { code: -32022, message: "Unsupported MCP protocol version", data: { supported: [MCP_DISCOVERY_VERSION] } } };
  }
  if (method === "server/discover") {
    return { kind: "discovery", result: completeMcpResult(method, {
      supportedVersions: [MCP_DISCOVERY_VERSION], capabilities: descriptor.capabilities, instructions: descriptor.instructions,
    }, descriptor.info) };
  }
  const capability = capabilityForMethod.get(method);
  if (!capability || !isRecord(descriptor.capabilities[capability])) {
    return { kind: "error", error: { code: -32601, message: "Method not supported with this MCP protocol version" } };
  }
  return { kind: "modern" };
}

export function completeMcpResult(method, result, info) {
  return {
    ...result,
    resultType: "complete",
    ...(method === "tools/call" ? {} : privateCache),
    _meta: { ...result._meta, [serverInfoKey]: info },
  };
}
