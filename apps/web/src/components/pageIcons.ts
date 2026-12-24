import {
  Activity,
  Cpu,
  DollarSign,
  FileSpreadsheet,
  Gauge,
  Home,
  Inbox,
  KeyRound,
  ScrollText,
  Settings,
  ShieldCheck,
  Sparkle,
  TrendingUp,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import type { PageId } from '../routes';

/** One icon per page, the same in the menu and in search. */
export const PAGE_ICONS: Record<PageId, LucideIcon> = {
  home: Home,
  inbox: Inbox,
  costs: DollarSign,
  savings: Sparkle,
  adoption: TrendingUp,
  chargeback: FileSpreadsheet,
  budgets: Wallet,
  people: Users,
  models: Cpu,
  guardrails: ShieldCheck,
  access: KeyRound,
  audit: ScrollText,
  health: Activity,
  settings: Settings,
  me: Gauge,
};
