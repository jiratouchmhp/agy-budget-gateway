import type { UserRole } from '@agy/shared';
import { formatRoleLabel } from '../../utils/format';
import { Field } from './parts';

const ROLES: UserRole[] = ['developer', 'team_manager', 'bu_admin', 'org_admin', 'finops_viewer'];

export function RoleSelect({ id, value, onChange }: { id: string; value: UserRole; onChange: (role: UserRole) => void }) {
  // A role that was given elsewhere stays visible instead of looking like another one.
  const options = ROLES.includes(value) ? ROLES : [...ROLES, value];
  return (
    <Field id={id} label="Role">
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as UserRole)} className="ledger-input">
        {options.map((role) => (
          <option key={role} value={role}>
            {formatRoleLabel(role)}
          </option>
        ))}
      </select>
    </Field>
  );
}
