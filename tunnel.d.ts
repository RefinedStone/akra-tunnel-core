export const TUNNEL_RUNTIME_SCHEMA_VERSION: 24;

export interface TunnelRuntimeStatusOptions {
  readonly manifestPath: string;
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
