import { parseDocument, stringify } from "yaml";
import type { FileSystem } from "./types.js";

export type FactOverride = { key: string; action: "accept" | "reject" | "edit"; value?: string };

export function serializeOverrides(overrides: FactOverride[]): string {
  return `schema: 1\noverrides:\n${overrides.map((item) => `  - key: ${item.key}\n    action: ${item.action}${item.value ? `\n    value: ${item.value}` : ""}`).join("\n")}\n`;
}

export function parseOverrides(content: string): FactOverride[] {
  const overrides: FactOverride[] = [];
  const blocks = content.split(/(?=\s{2}- key:)/).slice(1);
  for (const block of blocks) {
    const key = block.match(/key: (.+)/)?.[1]?.trim();
    const action = block.match(/action: (accept|reject|edit)/)?.[1] as
      FactOverride["action"] | undefined;
    const value = block.match(/value: (.+)/)?.[1]?.trim();
    if (key && action) overrides.push({ key, action, ...(value ? { value } : {}) });
  }
  return overrides;
}

export const SETTINGS_PATH = "settings.yml";
export const LEGACY_SETTINGS_PATHS = [
  "semantic.yml",
  "decision.yml",
  "telemetry.yml",
  "overrides.yml",
] as const;

export type SettingsDocument = Record<string, unknown>;

export function loadSettings(fs: FileSystem, aiwPath: string): SettingsDocument | undefined {
  const path = `${aiwPath}/${SETTINGS_PATH}`;
  if (!fs.exists(path)) return undefined;
  const document = parseDocument(fs.read(path));
  if (document.errors.length > 0) throw new Error(`Settings file ${path} is not valid YAML`);
  const root = document.toJSON();
  if (root === null) return {};
  if (typeof root !== "object" || Array.isArray(root))
    throw new Error(`Settings file ${path} must contain a YAML mapping`);
  return root as SettingsDocument;
}

export function saveSettingsSection(
  fs: FileSystem,
  aiwPath: string,
  section: string,
  value: unknown,
): void {
  const path = `${aiwPath}/${SETTINGS_PATH}`;
  const existing = loadSettings(fs, aiwPath) ?? {};
  existing[section] = value;
  const document = parseDocument(stringify(existing));
  document.set("schema", 1);
  fs.write(path, document.toString());
}

export function serializeSettingOverrides(overrides: FactOverride[]): unknown {
  return overrides.map((item) => ({
    key: item.key,
    action: item.action,
    ...(item.value ? { value: item.value } : {}),
  }));
}

export function readFactOverrides(fs: FileSystem, aiwPath: string): FactOverride[] {
  const settings = loadSettings(fs, aiwPath);
  if (settings !== undefined)
    return "overrides" in settings ? parseSettingOverrides(settings.overrides) : [];
  const legacyPath = `${aiwPath}/overrides.yml`;
  if (!fs.exists(legacyPath)) return [];
  return parseOverrides(fs.read(legacyPath));
}

export function saveSettingOverrides(
  fs: FileSystem,
  aiwPath: string,
  overrides: FactOverride[],
): void {
  saveSettingsSection(fs, aiwPath, "overrides", serializeSettingOverrides(overrides));
}

export function loadSkillExposureMode(fs: FileSystem, aiwPath: string): "core" | "all" {
  try {
    const settings = loadSettings(fs, aiwPath);
    const skills = settings?.skills;
    if (skills && typeof skills === "object" && !Array.isArray(skills)) {
      const exposure = (skills as Record<string, unknown>).exposure;
      if (exposure === "all" || exposure === "core") return exposure;
    }
  } catch {
    // Fall back to progressive core default if settings file is unreadable.
  }
  return "core";
}

export type UpdateCheckMode = "auto-check" | "notify" | "manual" | "off";
export type UpdateChannel = "stable" | "prerelease";

export type UpdateTargetsConfig = {
  cli: boolean;
  workspace: boolean;
  packs: boolean;
  skills: boolean;
};

export type UpdateSettings = {
  mode: UpdateCheckMode;
  checkIntervalHours: number;
  channel: UpdateChannel;
  targets: UpdateTargetsConfig;
};

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  mode: "auto-check",
  checkIntervalHours: 24,
  channel: "stable",
  targets: {
    cli: true,
    workspace: true,
    packs: true,
    skills: true,
  },
};

const VALID_UPDATE_MODES = new Set<UpdateCheckMode>(["auto-check", "notify", "manual", "off"]);
const VALID_UPDATE_CHANNELS = new Set<UpdateChannel>(["stable", "prerelease"]);

export function clampUpdateIntervalHours(hours: number): number {
  if (!Number.isFinite(hours)) return DEFAULT_UPDATE_SETTINGS.checkIntervalHours;
  return Math.max(1, Math.min(720, Math.round(hours)));
}

export function loadUpdateSettings(fs: FileSystem, aiwPath: string): UpdateSettings {
  const defaults: UpdateSettings = {
    mode: DEFAULT_UPDATE_SETTINGS.mode,
    checkIntervalHours: DEFAULT_UPDATE_SETTINGS.checkIntervalHours,
    channel: DEFAULT_UPDATE_SETTINGS.channel,
    targets: { ...DEFAULT_UPDATE_SETTINGS.targets },
  };
  try {
    const settings = loadSettings(fs, aiwPath);
    const raw = settings?.updates;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
    const section = raw as Record<string, unknown>;
    const mode =
      typeof section.mode === "string" && VALID_UPDATE_MODES.has(section.mode as UpdateCheckMode)
        ? (section.mode as UpdateCheckMode)
        : defaults.mode;
    const channel =
      typeof section.channel === "string" &&
      VALID_UPDATE_CHANNELS.has(section.channel as UpdateChannel)
        ? (section.channel as UpdateChannel)
        : defaults.channel;
    const checkIntervalHours =
      typeof section.checkIntervalHours === "number"
        ? clampUpdateIntervalHours(section.checkIntervalHours)
        : defaults.checkIntervalHours;
    const rawTargets =
      section.targets && typeof section.targets === "object" && !Array.isArray(section.targets)
        ? (section.targets as Record<string, unknown>)
        : {};
    return {
      mode,
      checkIntervalHours,
      channel,
      targets: {
        cli: typeof rawTargets.cli === "boolean" ? rawTargets.cli : defaults.targets.cli,
        workspace:
          typeof rawTargets.workspace === "boolean"
            ? rawTargets.workspace
            : defaults.targets.workspace,
        packs: typeof rawTargets.packs === "boolean" ? rawTargets.packs : defaults.targets.packs,
        skills:
          typeof rawTargets.skills === "boolean" ? rawTargets.skills : defaults.targets.skills,
      },
    };
  } catch {
    return defaults;
  }
}

export function saveUpdateSettings(
  fs: FileSystem,
  aiwPath: string,
  settings: UpdateSettings,
): void {
  saveSettingsSection(fs, aiwPath, "updates", {
    mode: settings.mode,
    checkIntervalHours: clampUpdateIntervalHours(settings.checkIntervalHours),
    channel: settings.channel,
    targets: {
      cli: settings.targets.cli,
      workspace: settings.targets.workspace,
      packs: settings.targets.packs,
      skills: settings.targets.skills,
    },
  });
}

export function parseSettingOverrides(raw: unknown): FactOverride[] {
  if (!Array.isArray(raw)) throw new Error("Settings overrides section must be a list");
  return raw.map((item): FactOverride => {
    if (!item || typeof item !== "object") throw new Error("Invalid settings override entry");
    const entry = item as Record<string, unknown>;
    if (typeof entry.key !== "string" || entry.key.trim() === "")
      throw new Error("Settings override key must be a non-empty string");
    if (entry.action !== "accept" && entry.action !== "reject" && entry.action !== "edit")
      throw new Error(`Invalid settings override action for key ${entry.key}`);
    if (entry.action === "edit" && (typeof entry.value !== "string" || entry.value === ""))
      throw new Error(`Settings override ${entry.key} requires a value for an edit action`);
    return {
      key: entry.key,
      action: entry.action,
      ...(typeof entry.value === "string" && entry.value !== "" ? { value: entry.value } : {}),
    };
  });
}
