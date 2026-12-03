export type RequestActivity = { kind: "file" | "workspace" | "git" | "build" | "test"; value: string };
export const REQUEST_ACTIVITY_LIMIT: 8;
export function sanitizeRequestActivity(input: unknown): RequestActivity | undefined;
export function requestActivities(input: unknown): RequestActivity[];
