import assert from "node:assert/strict";
import test from "node:test";
import { completeMcpResult, MCP_DISCOVERY_VERSION, MCP_PROTOCOL_VERSION_KEY, routeMcpRequest } from "akra-tunnel-core/protocol";

const info = { name: "synthetic-host", version: "1.0.0" };
const serverInfoKey = "io.modelcontextprotocol/serverInfo";
const metadata = { [MCP_PROTOCOL_VERSION_KEY]: MCP_DISCOVERY_VERSION, "io.modelcontextprotocol/clientCapabilities": {} };
const descriptor = { info, capabilities: { tools: {} } };
function freezeDeep(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeep(child);
  }
  return value;
}
const states = [
  { name: "running response", state: { running: true, completed: false, exitCode: null, nextSeq: 2, hasMore: false }, isError: false },
  { name: "failure despite a success-looking log", state: { running: false, completed: true, exitCode: 7, nextSeq: 3, hasMore: false }, isError: false },
  { name: "terminated process with undrained output", state: { running: false, completed: true, exitCode: 0, nextSeq: 4, hasMore: true } },
  { name: "fully drained output", state: { running: false, completed: true, exitCode: 0, nextSeq: 5, hasMore: false }, isError: false },
  { name: "host error independent of exit code", state: { running: false, completed: true, exitCode: 0, nextSeq: 6, hasMore: false }, isError: true },
  { name: "failed host with an error flag", state: { running: false, completed: true, exitCode: 9, nextSeq: 7, hasMore: false }, isError: true },
];
for (const fixture of states) {
  test("modern completion preserves " + fixture.name, () => {
    const input = freezeDeep({
      ...fixture.state,
      ...("isError" in fixture ? { isError: fixture.isError } : {}),
      content: [{ type: "text", text: "Synthetic build succeeded before process termination." }],
      structuredContent: { ...fixture.state, hostExtension: { label: "fixture", values: [1, 2] } },
      _meta: { "example/trace": { label: "fixture" }, [serverInfoKey]: { name: "old", version: "0" } },
      hostExtension: { detail: "preserve", cursor: { offset: 8 } },
      resultType: "host-local",
    });
    const before = structuredClone(input);
    const result = completeMcpResult("tools/call", input, info);
    assert.equal(result.resultType, "complete");
    for (const [key, value] of Object.entries(input)) {
      if (key !== "resultType" && key !== "_meta") assert.strictEqual(result[key], value, key);
    }
    assert.deepEqual(result._meta, { ...input._meta, [serverInfoKey]: info });
    assert.notStrictEqual(result, input);
    assert.notStrictEqual(result._meta, input._meta);
    assert.deepEqual(input, before);
    assert.equal(Object.hasOwn(result, "isError"), Object.hasOwn(input, "isError"));
    assert.equal(Object.hasOwn(result, "ttlMs"), false);
    assert.equal(Object.hasOwn(result, "cacheScope"), false);
  });
}
test("an output cursor chain survives completed MCP responses until the host drains it", () => {
  const responses = [
    { running: true, completed: false, exitCode: null, nextSeq: 2, hasMore: false, output: "started" },
    { running: false, completed: true, exitCode: 12, nextSeq: 4, hasMore: true, output: "partial" },
    { running: false, completed: true, exitCode: 12, nextSeq: 6, hasMore: false, output: "tail" },
  ];
  const wrapped = responses.map(payload => completeMcpResult("tools/call", payload, info));
  assert.deepEqual(wrapped.map(({ nextSeq, hasMore, exitCode }) => ({ nextSeq, hasMore, exitCode })),
    responses.map(({ nextSeq, hasMore, exitCode }) => ({ nextSeq, hasMore, exitCode })));
  assert(wrapped.every(result => result.resultType === "complete"));
  assert(wrapped.every(result => !Object.hasOwn(result, "isError")));
});
test("only matching modern JSON-RPC results are wrapped; legacy results and errors bypass completion", () => {
  const host = { content: [], isError: true, structuredContent: { exitCode: 2, nextSeq: 1, hasMore: true } };
  function adapter(method, requestMeta, reply) {
    const route = routeMcpRequest(method, requestMeta, descriptor);
    if (route.kind === "error") return { error: route.error };
    if (route.kind === "discovery") return { result: route.result };
    if ("error" in reply || route.kind === "legacy") return reply;
    return { result: completeMcpResult(method, reply.result, info) };
  }
  const legacy = { result: host };
  assert.strictEqual(adapter("tools/call", {}, legacy), legacy);
  const failure = { error: { code: -32000, message: "Synthetic transport failure" } };
  assert.strictEqual(adapter("tools/call", metadata, failure), failure);
  const modern = adapter("tools/call", metadata, { result: host });
  assert.equal(modern.result.isError, true);
  assert.strictEqual(modern.result.structuredContent, host.structuredContent);
  assert.equal(modern.result.resultType, "complete");
  const rejected = adapter("tools/call", { ...metadata, [MCP_PROTOCOL_VERSION_KEY]: "unsupported" }, { result: host });
  assert.equal(rejected.error.code, -32022);
  assert(!Object.hasOwn(rejected, "result"));
});

for (const method of ["tools/call", "resources/list"]) {
  test(method + " replaces reserved envelope fields while preserving host cache fields only for tool calls", () => {
    const input = freezeDeep({
      resultType: "host-local", ttlMs: 99, cacheScope: "public", cursor: 12,
      _meta: { "example/trace": "kept", [serverInfoKey]: { name: 123, version: false } },
    });
    const before = structuredClone(input);
    const result = completeMcpResult(method, input, info);
    assert.equal(result.resultType, "complete");
    assert.equal(result.cursor, 12);
    assert.equal(result._meta["example/trace"], "kept");
    assert.strictEqual(result._meta[serverInfoKey], info);
    assert.equal(result.ttlMs, method === "tools/call" ? 99 : 0);
    assert.equal(result.cacheScope, method === "tools/call" ? "public" : "private");
    assert.deepEqual(input, before);
  });
}
