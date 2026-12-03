const GIT_COMMANDS = new Set([
  "add", "am", "apply", "apply --check", "bisect", "branch", "checkout", "cherry-pick", "clone", "commit",
  "diff", "fetch", "grep", "init", "log", "merge", "mv", "pull", "push", "rebase", "reset", "restore",
  "revert", "rev-parse", "rm", "show", "stash", "status", "switch", "tag", "worktree",
]);
const BUILDS = new Set(["npm build script", "Rust compile", "Rust check", "Gradle build", ".NET build"]);
const TESTS = new Set(["npm test script", "Rust tests", "Gradle tests", "Vitest", "Jest", "pytest", ".NET tests"]);
const SOURCE_PATH = /^[\p{L}\p{N}_@+() -][\p{L}\p{N}_@+(). /-]{0,179}\.(?:rs|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|cs|c|cc|cpp|h|hpp|go|java|kt|dart|swift|gradle|sh|ps1|html|css|scss|sql|md)$/iu;
const PRIVATE_PATH_SEGMENT = /^(?:\.|node_modules$|secrets?(?:[_. -]|$)|credentials?(?:[_. -]|$)|tokens?(?:[_. -]|$)|private[-_. ]?keys?(?:[_. -]|$))/i;
export const REQUEST_ACTIVITY_LIMIT = 8;

export function sanitizeRequestActivity(input) {
  if (!input || typeof input !== "object") return undefined;
  const { kind, value } = input;
  if (typeof value !== "string") return undefined;
  if ((kind === "file" || kind === "workspace") && SOURCE_PATH.test(value)
    && !value.split("/").some(part => !part.trim() || PRIVATE_PATH_SEGMENT.test(part.trim()))) return { kind, value };
  if (kind === "git" && GIT_COMMANDS.has(value)) return { kind, value };
  if (kind === "build" && BUILDS.has(value)) return { kind, value };
  if (kind === "test" && TESTS.has(value)) return { kind, value };
}

export function requestActivities(input) {
  return Array.isArray(input)
    ? input.slice(0, REQUEST_ACTIVITY_LIMIT).flatMap(item => sanitizeRequestActivity(item) ?? [])
    : [];
}
