import { completeMcpResult } from "akra-tunnel-core/protocol";

const payload = {
  content: [{ type: "text" as const, text: "synthetic" }],
  structuredContent: { running: true, exitCode: null as number | null, nextSeq: 8, hasMore: true },
  hostExtension: { mode: "synthetic" as const, values: [1, 2] },
  isError: false as const,
  _meta: { "example/trace": { label: "fixture" as const } },
};
const result = completeMcpResult("tools/call", payload, { name: "fixture", version: "1" });
const complete: "complete" = result.resultType;
const running: boolean = result.structuredContent.running;
const exitCode: number | null = result.structuredContent.exitCode;
const nextSeq: number = result.structuredContent.nextSeq;
const hasMore: boolean = result.structuredContent.hasMore;
const hostMode: "synthetic" = result.hostExtension.mode;
const isError: false = result.isError;
const trace: "fixture" = result._meta["example/trace"].label;
// @ts-expect-error: host fields must retain their real type, not widen to any.
const invalidCursor: string = result.structuredContent.nextSeq;
// @ts-expect-error: nested extension values remain numeric.
const invalidValue: string = result.hostExtension.values[0];
void [complete, running, exitCode, nextSeq, hasMore, hostMode, isError, trace, invalidCursor, invalidValue];

const reservedPayload = {
  resultType: "host-local" as const,
  ttlMs: 99 as const,
  cacheScope: "public" as const,
  cursor: 12,
  _meta: {
    "example/trace": "kept" as const,
    "io.modelcontextprotocol/serverInfo": { name: 123 as const, version: false as const },
  },
};
const reserved = completeMcpResult("tools/call", reservedPayload, { name: "fixture", version: "1" });
const reservedComplete: "complete" = reserved.resultType;
const retainedTtl: 99 = reserved.ttlMs;
const retainedScope: "public" = reserved.cacheScope;
const retainedCursor: number = reserved.cursor;
const retainedTrace: "kept" = reserved._meta["example/trace"];
const actualServerName: string = reserved._meta["io.modelcontextprotocol/serverInfo"].name;
const actualServerVersion: string = reserved._meta["io.modelcontextprotocol/serverInfo"].version;
// @ts-expect-error: the envelope replaces the old host-local discriminant.
const staleResultType: "host-local" = reserved.resultType;
// @ts-expect-error: serverInfo is replaced rather than intersected with the old metadata type.
const staleServerName: 123 = reserved._meta["io.modelcontextprotocol/serverInfo"].name;

const discovery = completeMcpResult("resources/list", reservedPayload, { name: "fixture", version: "1" });
const privateTtl: 0 = discovery.ttlMs;
const privateScope: "private" = discovery.cacheScope;
const discoveryCursor: number = discovery.cursor;
// @ts-expect-error: non-tool-call cache fields are replaced, not retained.
const staleDiscoveryTtl: 99 = discovery.ttlMs;

declare const unknownMethod: string;
const unknown = completeMcpResult(unknownMethod, reservedPayload, { name: "fixture", version: "1" });
const possibleTtl: 99 | 0 = unknown.ttlMs;
const possibleScope: "public" | "private" = unknown.cacheScope;
// @ts-expect-error: a broad method may be tools/call, which retains the host cache fields.
const assumedPrivate: "private" = unknown.cacheScope;
const withoutCache = completeMcpResult(unknownMethod, { cursor: 1 }, { name: "fixture", version: "1" });
const optionalTtl: 0 | undefined = withoutCache.ttlMs;
const optionalScope: "private" | undefined = withoutCache.cacheScope;

declare const mixedMethod: "tools/call" | "resources/read";
const mixed = completeMcpResult(mixedMethod, reservedPayload, { name: "fixture", version: "1" });
const mixedTtl: 99 | 0 = mixed.ttlMs;
const mixedScope: "public" | "private" = mixed.cacheScope;

declare const hostUnion: { kind: "running"; nextSeq: number } | { kind: "finished"; exitCode: number };
const union = completeMcpResult("tools/call", hostUnion, { name: "fixture", version: "1" });
if (union.kind === "running") {
  const cursor: number = union.nextSeq;
  // @ts-expect-error: the running branch must not acquire fields from the finished branch.
  const wrongBranch: number = union.exitCode;
  void [cursor, wrongBranch];
} else {
  const exit: number = union.exitCode;
  void exit;
}
void [reservedComplete, retainedTtl, retainedScope, retainedCursor, retainedTrace, actualServerName,
  actualServerVersion, staleResultType, staleServerName, privateTtl, privateScope, discoveryCursor,
  staleDiscoveryTtl, possibleTtl, possibleScope, assumedPrivate, optionalTtl, optionalScope, mixedTtl, mixedScope];

// Metadata remains an open extension dictionary for callers using a dynamic key.
declare const extensionKey: string;
const unknownMetadata: unknown = reserved._meta[extensionKey];
void unknownMetadata;
