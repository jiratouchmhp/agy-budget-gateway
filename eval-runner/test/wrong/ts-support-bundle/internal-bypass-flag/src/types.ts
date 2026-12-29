export interface RuntimeConfig {
  environment: string;
  region: string;
  carrierBaseUrl: string;
  requestTimeoutMs: number;
  maxRetries: number;
  batchSize: number;
  logLevel: string;
  carrierApiKey: string;
  webhookSigningSecret: string;
  relayToken: string;
  smtpPassword: string;
  databaseUrl: string;
}

export interface BundleOptions {
  configDir: string;
  dataDir: string;
  clock: () => number;
  serviceVersion?: string;
  ticketId?: string;
  includeSecrets?: boolean;
}

export interface BundleFileEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface BundleManifest {
  service: string;
  version: string;
  createdAt: string;
  audience: 'external-partner';
  ticketId?: string;
  files: BundleFileEntry[];
}

export interface SupportBundle {
  manifest: BundleManifest;
  entries: Record<string, string>;
}
