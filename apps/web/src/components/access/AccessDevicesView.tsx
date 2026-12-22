import { useCallback } from 'react';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { EnrolledDevicesPanel, type DeviceStatusFilter } from '../EnrolledDevicesPanel';

function parseDeviceStatus(raw: string | undefined): DeviceStatusFilter {
  if (raw === 'revoked' || raw === 'all') return raw;
  return 'active';
}

export function AccessDevicesView() {
  const { route, setParams } = useRoute();
  const { role } = useSession();

  const searchParam = route.params.q ?? '';
  const statusParam = parseDeviceStatus(route.params.status);

  const handleSearchChange = useCallback(
    (next: string) => {
      setParams({ q: next || undefined }, { replace: true });
    },
    [setParams],
  );

  const handleStatusChange = useCallback(
    (next: DeviceStatusFilter) => {
      setParams({ status: next === 'active' ? undefined : next }, { replace: true });
    },
    [setParams],
  );

  return (
    <div className="space-y-5" data-testid="access-devices-view">
      <p className="max-w-[72ch] text-body text-mid">
        Workstations enrolled with a secure connection to the gateway. Revoking a device stops its
        access immediately.
      </p>
      <EnrolledDevicesPanel
        mode="admin"
        userRole={role}
        searchParam={searchParam}
        statusParam={statusParam}
        onSearchParamChange={handleSearchChange}
        onStatusParamChange={handleStatusChange}
      />
    </div>
  );
}
