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
