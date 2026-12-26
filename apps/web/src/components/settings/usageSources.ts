import type { OpsCapabilities, OpsSettings } from '@agy/shared';

export interface UsageSource {
  id: 'log' | 'proxy' | 'direct' | 'bill';
  label: string;
  setUp: boolean;
}

/** Where usage numbers come from. A table can be set here or when the console was installed. */
export function usageSources(settings: OpsSettings, capabilities: OpsCapabilities): UsageSource[] {
  return [
    { id: 'log', label: 'Request log', setUp: true },
    { id: 'proxy', label: 'Gateway proxy', setUp: capabilities.liveGatewayConnected },
    {
      id: 'direct',
      label: 'Direct calls',
      setUp: capabilities.directVertexPaygConfigured ?? Boolean(settings.bqAgyVertexDirectTable || settings.bqAgyVertexAuditTable),
    },
    { id: 'bill', label: 'Cloud billing export', setUp: capabilities.billingExportConfigured },
  ];
}
