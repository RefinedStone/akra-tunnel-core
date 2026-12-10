import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const TUNNEL_RUNTIME_SCHEMA_VERSION = 24;
// These formats use top-level SHA-256 fields for the caller's declared artifacts.
const readableSchemas = new Set([22, 23, 24]);

function defaultTunnelHome(env, userHome) {
  if (process.platform === "win32") return resolve(env.APPDATA?.trim() || userHome, "AkraTunnel");
  if (process.platform === "darwin") return resolve(userHome, "Library", "Application Support", "AkraTunnel");
  return resolve(env.XDG_CONFIG_HOME?.trim() || join(userHome, ".config"), "akra-tunnel");
}

/** Resolve the Tunnel settings home consistently for Desktop and Launcher. */
export function resolveTunnelHome(env = process.env, userHome = homedir()) {
  const override = env.AKRA_TUNNEL_HOME?.trim();
  return override ? resolve(override) : defaultTunnelHome(env, userHome);
}

function canonicalHome(home) {
  try {
    return realpathSync.native(home);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return resolve(home);
  }
}

/** Keep the default home's existing aliases. Give each other home its own alias registry. */
export function resolveTunnelClientState(home, env = process.env, userHome = homedir()) {
  const selected = canonicalHome(home);
  const defaultHome = canonicalHome(defaultTunnelHome(env, userHome));
  const sameHome = process.platform === "win32"
    ? selected.toLowerCase() === defaultHome.toLowerCase() : selected === defaultHome;
  return sameHome
    ? { isolated: false, directory: env.TUNNEL_CLIENT_STATE_DIR?.trim() || undefined }
    : { isolated: true, directory: join(selected, "client-state") };
}

/** Read the agent's own package. Node's ancestor lookup is unsuitable for an installation check. */
export async function installedCoreContractSha256(runtimeRoot) {
  const directory = join(runtimeRoot, "node_modules", "akra-tunnel-core");
  const manifest = await readFile(join(directory, "package.json"));
  const pkg = JSON.parse(manifest);
  if (pkg.name !== "akra-tunnel-core") throw new Error("Invalid installed core package");
  const hash = createHash("sha256");
  hash.update(createHash("sha256").update(manifest).digest());
  for (const name of ["protocol", "activity"]) {
    const filename = name + ".mjs";
    const entry = pkg.exports?.["./" + name];
    // The published contract uses unconditional ESM runtime files and a types entry.
    if (entry?.default !== "./" + filename || Object.keys(entry).some(key => key !== "types" && key !== "default")) {
      throw new Error("Unexpected installed core export: " + name);
    }
    const bytes = await readFile(join(directory, filename));
    if (bytes.length === 0) throw new Error("Empty installed core export: " + name);
    hash.update(createHash("sha256").update(bytes).digest());
  }
  // Older core packages did not export the shared engine; retain their exact digest.
  const engine = pkg.exports?.["./legacy/engine"];
  if (engine !== undefined) {
    if (engine?.default !== "./legacy/engine/index.mjs" || Object.keys(engine).some(key => key !== "types" && key !== "default")) {
      throw new Error("Unexpected installed core export: legacy/engine");
    }
    for (const name of ["index", "continuation-chat-tag", "continuation-contracts", "continuation-store", "continuation-enrollment", "continuation-runner", "private-directory"]) {
      const bytes = await readFile(join(directory, "legacy", "engine", name + ".mjs"));
      if (bytes.length === 0) throw new Error("Empty installed core engine: " + name);
      hash.update(createHash("sha256").update(bytes).digest());
    }
  }
  return hash.digest("hex");
}

export class TunnelRuntimeService {
  #manifestPath;
  #schemaVersion;
  #artifacts;
  #verifyInstalledCore;

  constructor({ manifestPath, schemaVersion, artifacts, verifyInstalledCore = false }) {
    this.#manifestPath = resolve(manifestPath);
    this.#schemaVersion = schemaVersion;
    this.#verifyInstalledCore = verifyInstalledCore;
    this.#artifacts = Object.entries(artifacts).map(([key, file]) => [key, resolve(file)]);
    if (this.#artifacts.length === 0) throw new TypeError("At least one runtime artifact is required");
  }

  async getStatus() {
    let raw;
    try {
      raw = await readFile(this.#manifestPath, "utf8");
    } catch (error) {
      return { state: error.code === "ENOENT" ? "missing" : "invalid" };
    }
    try {
      const manifest = JSON.parse(raw);
      const schema = manifest?.schemaVersion;
      const supported = this.#schemaVersion === undefined ? readableSchemas.has(schema) : schema === this.#schemaVersion;
      if (!supported) return { state: "invalid" };
      for (const [key, file] of this.#artifacts) {
        const digest = Object.hasOwn(manifest, key) && manifest[key];
        if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return { state: "invalid" };
        if (createHash("sha256").update(await readFile(file)).digest("hex") !== digest) {
          return { state: "invalid" };
        }
      }
      if (this.#verifyInstalledCore && schema >= 24) {
        const actual = await installedCoreContractSha256(dirname(this.#manifestPath));
        if (Object.hasOwn(manifest, "coreContractSha256") && actual !== manifest.coreContractSha256) {
          return { state: "invalid" };
        }
      }
      return { state: "ready" };
    } catch {
      return { state: "invalid" };
    }
  }
}
