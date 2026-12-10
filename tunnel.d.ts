export const TUNNEL_RUNTIME_SCHEMA_VERSION: 24;

type Environment = Readonly<Record<string, string | undefined>>;

export function resolveTunnelHome(env?: Environment, userHome?: string): string;

/** The value to pass as TUNNEL_CLIENT_STATE_DIR, or undefined to use the client's default. */
export function tunnelClientStateOverride(home: string, env?: Environment, userHome?: string): string | undefined;

export function installedCoreContractSha256(runtimeRoot: string): Promise<string>;

export interface TunnelRuntimeStatusOptions {
  readonly manifestPath: string;
  /** For installed agents, also check the schema-specific local core package. */
  readonly verifyInstalledCore?: boolean;
  /** When omitted, verify any manifest schema supported by this reader. */
  readonly schemaVersion?: number;
  readonly artifacts: Readonly<Record<string, string>>;
}

export interface TunnelRuntimeStatus {
  readonly state: "ready" | "missing" | "invalid";
}

export class TunnelRuntimeService {
  constructor(options: TunnelRuntimeStatusOptions);
  getStatus(): Promise<TunnelRuntimeStatus>;
}
