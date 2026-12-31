import { featureDocsForSettings } from "@ardurbot/core";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import {
  Blocks,
  BookOpen,
  Brain,
  Cable,
  CloudDownload,
  Code,
  Cpu,
  Download,
  Gauge,
  GraduationCap,
  HardDrive,
  Laptop,
  LayoutDashboard,
  Plug,
  Puzzle,
  Server,
  Settings,
  Shield,
  Smartphone,
  Sparkles,
  User,
  Volume2,
} from "lucide-react";
import type { ComponentType, LazyExoticComponent } from "react";
import { lazy } from "../lib/preload-recovery";
import type { SettingsContext, SettingsPageProps, SettingsSection } from "./settings-types";

export const SETTINGS_GROUPS = ["Settings", "Desktop app", "Customize", "Platform"] as const;
export const settingsGroupLabels = {
  Settings: msg`Settings`,
  "Desktop app": msg`Desktop app`,
  Customize: msg`Customize`,
  Platform: msg`Platform`,
};
export type SettingsRegistration = {
  id: SettingsSection;
  docsFeatureId: string | null;
  group: "Settings" | "Desktop app" | "Customize" | "Platform";
  label: MessageDescriptor;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  component: LazyExoticComponent<ComponentType<SettingsPageProps>>;
  searchLabels?: MessageDescriptor[];
  available: (context: SettingsContext) => boolean;
};
export const always = () => true;
export const desktopOnly = (context: SettingsContext) => context.desktop;
export const ownerOnly = (context: SettingsContext) => context.isDeploymentOwner;
const hasUpdates = (context: SettingsContext) =>
  context.desktopUpdates === true || (context.isDeploymentOwner && context.serverUpdates === true);

/** Replace one entry when a page lands; no shell switch or eager page import is needed. */
// biome-ignore format: One registration per line keeps independent settings streams easy to merge.
const settingsEntries: Omit<SettingsRegistration, "docsFeatureId">[] = [
  { id: "general", searchLabels: [msg`Open to`, msg`Theme`, msg`Chat font`, msg`Motion`, msg`Notifications`, msg`Trusted folders`, msg`Language`], group: "Settings", label: msg`General`, icon: Settings, component: lazy(() => import("./settings/GeneralSettings")), available: always },
  { id: "account", searchLabels: [msg`Password`, msg`Full name`, msg`What should your bots call you?`, msg`Avatar`, msg`Local devices`, msg`Active sessions`, msg`Advanced`], group: "Settings", label: msg`Account`, icon: User, component: lazy(() => import("./account/AccountSettings")), available: always },
  { id: "privacy", searchLabels: [msg`Export data`, msg`Export memory`, msg`Uploaded files`, msg`Memory preferences`, msg`Learning consent`], group: "Settings", label: msg`Privacy`, icon: Shield, component: lazy(() => import("./settings/PrivacySettings")), available: always },
  { id: "capabilities", group: "Settings", label: msg`Capabilities`, icon: Sparkles, component: lazy(() => import("./capabilities/CapabilitiesSettings")), available: always },
  { id: "memory", group: "Settings", label: msg`Memory`, icon: Brain, component: lazy(() => import("./memory/MemorySettings")), available: always },
  { id: "models", group: "Settings", label: msg`Models`, icon: Cpu, component: lazy(() => import("./settings/ModelsSection")), available: always },
  { id: "computer", group: "Settings", label: msg`Computers`, icon: Server, component: lazy(() => import("./AccountSettingsOverlay").then((m) => ({ default: m.ComputerSettingsPanel }))), available: ownerOnly },
  { id: "devices", group: "Settings", label: msg`Devices`, icon: Smartphone, component: lazy(() => import("./settings/DevicesSection")), available: ownerOnly },
  { id: "voice", group: "Settings", label: msg`Voice`, icon: Volume2, component: lazy(() => import("./settings/VoiceSection")), available: always },
  { id: "usage", group: "Settings", label: msg`Usage`, icon: Gauge, component: lazy(() => import("./AccountSettingsOverlay").then((m) => ({ default: m.UsageSettingsPanel }))), available: always },
  { id: "learning", group: "Settings", label: msg`Learning`, icon: BookOpen, component: lazy(() => import("./settings/LearningSection")), available: always },
  { id: "system", group: "Desktop app", label: msg`System`, icon: Laptop, component: lazy(() => import("./system/SystemPage")), available: desktopOnly },
  { id: "storage", group: "Desktop app", label: msg`Storage`, icon: HardDrive, component: lazy(() => import("./storage/StorageSettings")), available: desktopOnly },
  { id: "extensions", group: "Desktop app", label: msg`Extensions`, icon: Puzzle, component: lazy(() => import("./customize/ExtensionsPage")), available: desktopOnly },
  { id: "developer", group: "Desktop app", label: msg`Developer`, icon: Code, component: lazy(() => import("./customize/DeveloperPage")), available: desktopOnly },
  { id: "skills", group: "Customize", label: msg`Skills`, icon: GraduationCap, component: lazy(() => import("./customize/SkillsPage")), available: always },
  { id: "import", group: "Customize", label: msg`Import`, icon: Download, component: lazy(() => import("./import/LocalImportPage").then((m) => ({ default: m.LocalImportPage }))), available: ownerOnly },
  { id: "integrations", group: "Customize", label: msg`Integrations`, icon: Plug, component: lazy(() => import("./settings/IntegrationsSection")), available: always },
  { id: "boards", group: "Customize", label: msg`Boards`, searchLabels: [msg`Default board`, msg`Beads`, msg`Registered folders`, msg`Allowed bots`, msg`Bots keep the board and memory current`, msg`Learning review`, msg`Learning reviewer`], icon: LayoutDashboard, component: lazy(() => import("./board/BoardsSettings")), available: ownerOnly },
  { id: "mcp", group: "Customize", label: msg`MCP`, icon: Cable, component: lazy(() => import("./settings/McpSection")), available: always },
  { id: "plugins", group: "Customize", label: msg`Plugins`, icon: Blocks, component: lazy(() => import("./customize/PluginsPage")), available: always },
  { id: "updates", group: "Platform", label: msg`Updates`, icon: CloudDownload, component: lazy(() => import("./AccountSettingsOverlay").then((m) => ({ default: m.UpdatesSettingsPanel }))), available: hasUpdates },
];

export const settingsSections: SettingsRegistration[] = settingsEntries.map((entry) => ({
  ...entry,
  docsFeatureId: featureDocsForSettings(entry.id),
}));
