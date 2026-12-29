import type { ComponentType } from 'react';
import {
  MessageSquare,
  ChartNoAxesCombined,
  Users,
  Layers,
  BookOpen,
  Settings,
  GitBranch,
  Brain,
  FolderOpen,
  Inbox,
  KeyRound,
  SquareTerminal,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { ExtensionsPage } from '../features/extensions/client';
import { SearchPage } from '../features/search/client';
import { manifest as extensions } from '../features/extensions/manifest';
import { manifest as search } from '../features/search/manifest';
import { ChatPage } from '../features/chat/client';
import { ChatProductionTopbar } from '../features/llm-production/chat-controls';
import { ProductionPage } from '../features/llm-production/client';
import { ProductionSettingsPage } from '../features/llm-production/settings';
import { ProductionAdminSettingsPage } from '../features/llm-production/admin-settings';
import { manifest as production } from '../features/llm-production/manifest';
import { UsagePage } from '../features/usage/client';
import { UsersPage } from '../features/users/client';
import { ModelsPage } from '../features/models/client';
import { GatewaySettingsPage } from '../features/openai-gateway/client';
import { manifest as openaiGateway } from '../features/openai-gateway/manifest';
import { PromptsPage } from '../features/prompts/client';
import { PromptsSettings } from '../features/prompts/settings';
import { RelayPage } from '../features/relay/client';
import { manifest as relay } from '../features/relay/manifest';
import { manifest as codexWeb } from '../features/codex-web/manifest';
import { CodexWebPage } from '../features/codex-web/client';
import { ContextManagerSettings } from '../features/context-manager/client';
import { MemoryPage, MemorySettingsPage } from '../features/memory/client';
import { manifest as memory } from '../features/memory/manifest';
import { manifest as contextManager } from '../features/context-manager/manifest';
import { PreferencesPage } from '../features/preferences/client';
import { manifest as preferences } from '../features/preferences/manifest';
import { AccountPage } from '../features/auth/client';
import { manifest as chat } from '../features/chat/manifest';
import { manifest as usage } from '../features/usage/manifest';
import { manifest as users } from '../features/users/manifest';
import { manifest as models } from '../features/models/manifest';
import { manifest as prompts } from '../features/prompts/manifest';
import { manifest as auth } from '../features/auth/manifest';
import type { FeatureManifest } from '../shared/types';
export interface ClientFeature {
  manifest: FeatureManifest;
  icon: LucideIcon;
  component: ComponentType;
  placement: 'workspace' | 'statistics' | 'settings';
  settingsLabel?: string;
  settingsParent?: string;
  /** Optional settings page for a feature that also has a workspace page. */
  settingsComponent?: ComponentType;
  /** A feature-owned settings panel exposed only in the administrator group. */
  adminSettingsComponent?: ComponentType;
  adminSettingsLabel?: string;
  /** Optional feature-owned controls in the Shell header. */
  topbarComponent?: ComponentType;
}
// Build-time client catalog; runtime availability comes from the authenticated server registry.
export const clientFeatures: ClientFeature[] = [
  { placement: 'settings', manifest: extensions, icon: Layers, component: ExtensionsPage },
  {
    placement: 'settings',
    manifest: search,
    icon: Layers,
    component: SearchPage,
    settingsParent: 'extensions',
  },
  {
    placement: 'workspace',
    manifest: chat,
    icon: MessageSquare,
    component: ChatPage,
    topbarComponent: ChatProductionTopbar,
  },
  {
    placement: 'workspace',
    manifest: production,
    icon: FolderOpen,
    component: ProductionPage,
    settingsLabel: '产物空间',
    settingsComponent: ProductionSettingsPage,
    adminSettingsComponent: ProductionAdminSettingsPage,
    adminSettingsLabel: '产物容量',
  },
  {
    placement: 'settings',
    settingsLabel: '上下文管理',
    manifest: contextManager,
    icon: GitBranch,
    component: ContextManagerSettings,
  },
  {
    placement: 'workspace',
    manifest: prompts,
    icon: BookOpen,
    component: PromptsPage,
    settingsComponent: PromptsSettings,
  },
  {
    placement: 'workspace',
    manifest: memory,
    icon: Brain,
    component: MemoryPage,
    settingsLabel: '记忆管理',
    settingsComponent: MemorySettingsPage,
  },
  { placement: 'workspace', manifest: relay, icon: Inbox, component: RelayPage },
  { placement: 'workspace', manifest: codexWeb, icon: SquareTerminal, component: CodexWebPage },
  { placement: 'statistics', manifest: usage, icon: ChartNoAxesCombined, component: UsagePage },
  { placement: 'settings', manifest: models, icon: Layers, component: ModelsPage },
  {
    placement: 'settings',
    manifest: openaiGateway,
    icon: KeyRound,
    component: GatewaySettingsPage,
  },
  { placement: 'settings', manifest: users, icon: Users, component: UsersPage },
  {
    placement: 'settings',
    settingsLabel: '通用设置',
    manifest: preferences,
    icon: Settings,
    component: PreferencesPage,
  },
  {
    placement: 'settings',
    settingsLabel: '账户设置',
    manifest: auth,
    icon: Settings,
    component: AccountPage,
  },
];
