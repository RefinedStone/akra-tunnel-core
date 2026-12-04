import assert from "node:assert/strict";
import test from "node:test";
import { MCP_DISCOVERY_VERSION, MCP_PROTOCOL_VERSION_KEY, completeMcpResult, continuationClientName, routeMcpRequest } from "akra-tunnel-core/protocol";
import { requestActivities } from "akra-tunnel-core/activity";

const info = { name: "example", version: "1" };
const descriptor = { info, capabilities: { tools: {}, resources: {} }, instructions: "Example" };
const meta = {
  [MCP_PROTOCOL_VERSION_KEY]: MCP_DISCOVERY_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const route = (method, metadata) => routeMcpRequest(method, metadata, descriptor);

test("discovery shares a transport with legacy callers without changing their identity", () => {
  assert.deepEqual(route("server/discover", meta).result, {
    resultType: "complete", ...{ capabilities: descriptor.capabilities, instructions: descriptor.instructions },
    supportedVersions: [MCP_DISCOVERY_VERSION], ttlMs: 0, cacheScope: "private",
    _meta: { "io.modelcontextprotocol/serverInfo": info },
  });
  assert.equal(route("tools/call", meta).kind, "modern");
  assert.equal(route("tools/call", {}).kind, "legacy");
  assert.equal(continuationClientName("legacy", meta), undefined);
  assert.equal(continuationClientName("legacy", {}), "legacy");
  assert.equal(continuationClientName("legacy", { ...meta, "io.modelcontextprotocol/clientInfo": info }), info.name);
});

test("modern requests validate metadata, version and supported methods", () => {
  assert.equal(route("server/discover").error.code, -32602);
  assert.equal(route("tools/list", { ...meta, "io.modelcontextprotocol/clientCapabilities": [] }).error.code, -32602);
  const unsupported = route("tools/list", { ...meta, [MCP_PROTOCOL_VERSION_KEY]: "other" });
  assert.equal(unsupported.error.code, -32022);
  assert.deepEqual(unsupported.error.data.supported, [MCP_DISCOVERY_VERSION]);
  assert.equal(route("unknown", meta).error.code, -32601);
  const toolsOnly = { ...descriptor, capabilities: { tools: {} } };
  assert.equal(routeMcpRequest("resources/list", meta, toolsOnly).error.code, -32601);
  assert.equal(routeMcpRequest("tools/list", meta, toolsOnly).kind, "modern");
  assert.equal(routeMcpRequest("tools/call", meta, { ...descriptor, capabilities: {} }).error.code, -32601);
  for (const method of ["tools/list", "resources/list", "resources/read", "resources/templates/list"]) {
    assert.equal(route(method, meta).kind, "modern");
    assert.equal(completeMcpResult(method, {}, info).cacheScope, "private");
  }
  const original = { _meta: { extra: 1 }, content: [] };
  const result = completeMcpResult("tools/call", original, info);
  assert.equal(result.ttlMs, undefined);
  assert.equal(result._meta.extra, 1);
  assert.deepEqual(original._meta, { extra: 1 });
});

test("activity summaries drop raw arguments and private or absolute paths and bound the input", () => {
  const file = { kind: "file", value: "src/demo.rs" };
  const git = { kind: "git", value: "status" };
  assert.deepEqual(requestActivities([file, { ...git, args: ["private"] }, { ...git, value: "push origin main" },
    ...["/tmp/demo.rs", "../demo.rs", "dir/credentials.md", ".git/config.ts"].map(value => ({ kind: "file", value }))]), [file, git]);
  assert.equal(requestActivities(Array(20).fill(file)).length, 8);
  assert.deepEqual(requestActivities([null, 1, {}]), []);
});
