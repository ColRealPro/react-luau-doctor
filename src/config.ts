import fs from "node:fs";
import path from "node:path";
import { rulesById } from "./rules";

import type {
  BlockingLevel,
  Category,
  DoctorConfig,
  RuleSetting,
  ScanScope,
  Severity,
} from "./types";

export const CONFIG_NAME = "react-luau-doctor.config.json";

const SEVERITIES = new Set<RuleSetting>([
  "off",
  "error",
  "warning",
  "suggestion",
]);

const SCOPES = new Set<ScanScope>(["full", "files", "changed", "lines"]);
const BLOCKING_LEVELS = new Set<BlockingLevel>(["error", "warning", "none"]);

export const CATEGORIES = new Set<Category>([
  "Hooks",
  "Render",
  "Effects",
  "State",
  "Components",
  "Bindings",
  "Roblox",
  "Luau",
  "Performance",
]);

export function configSchema() {
  const strings = { type: "array", items: { type: "string" } };

  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "React-Luau Doctor project config",
    type: "object",
    additionalProperties: false,

    properties: {
      $schema: {
        type: "string",
        description: "JSON schema used by your editor",
      },

      include: {
        ...strings,
        description: "File globs to include in project scans",
      },

      ignore: {
        ...strings,
        description: "File globs and directories to exclude from project scans",
      },

      projects: { ...strings, description: "Project directories to scan" },

      rules: {
        type: "object",
        description: "Override a rule severity or turn it off for this project",
        additionalProperties: false,

        properties: Object.fromEntries(
          [...rulesById.values()].map((rule) => [
            rule.id,
            {
              type: "string",
              enum: [...SEVERITIES],
              default: rule.severity,
              description: rule.description.replace(/\.$/, ""),
            },
          ]),
        ),
      },

      categories: {
        type: "array",
        items: { type: "string", enum: [...CATEGORIES] },
        description: "Limit findings to these categories",
      },

      scope: {
        type: "string",
        enum: [...SCOPES],
        description: "Choose which files or changed lines to report",
      },

      diff: {
        type: ["boolean", "string"],

        description:
          "Report introduced findings against HEAD or a specific Git ref",
      },

      base: {
        type: "string",
        description: "Git ref used as the baseline for changed scope",
      },

      verbose: {
        type: "boolean",
        description: "Include detailed findings in CLI output",
      },

      blocking: {
        type: "string",
        enum: [...BLOCKING_LEVELS],
        description: "Minimum severity that fails the CLI exit gate",
      },

      warnings: {
        type: "boolean",
        description: "Include warning findings in CLI output",
      },

      respectInlineDisables: {
        type: "boolean",
        description: "Honor inline suppression comments",
      },
    },
  };
}

export interface LoadedConfig {
  config: DoctorConfig;
  filename: string | null;
}

export function loadConfigWithSource(root: string): LoadedConfig {
  const candidate = path.join(root, CONFIG_NAME);

  if (!fs.existsSync(candidate)) return { config: {}, filename: null };

  let parsed: DoctorConfig;

  try {
    parsed = JSON.parse(fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
  }

  validateConfig(parsed, candidate);

  return { config: parsed, filename: candidate };
}

export function loadConfig(root: string): DoctorConfig {
  return loadConfigWithSource(root).config;
}

export function validateKnownRules(config: DoctorConfig): void {
  for (const ruleId of Object.keys(config.rules ?? {})) {
    if (!rulesById.has(ruleId))
      throw new Error(`Unknown configured rule: ${ruleId}`);
  }
}

function validateStringArray(
  value: unknown,
  field: string,
  filename: string,
): void {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new Error(`${filename}: ${field} must be an array of strings`);
  }
}

function validateConfig(config: DoctorConfig, filename: string): void {
  if (config.include !== undefined)
    validateStringArray(config.include, "include", filename);

  if (config.ignore !== undefined)
    validateStringArray(config.ignore, "ignore", filename);

  if (config.projects !== undefined)
    validateStringArray(config.projects, "projects", filename);

  if (config.categories !== undefined) {
    if (!Array.isArray(config.categories))
      throw new Error(`${filename}: categories must be an array`);

    for (const category of config.categories) {
      if (!CATEGORIES.has(category))
        throw new Error(`${filename}: ${unknownCategoryMessage(String(category))}`);
    }
  }

  if (config.rules !== undefined) {
    if (!config.rules || typeof config.rules !== "object" || Array.isArray(config.rules))
      throw new Error(`${filename}: rules must be an object`);

    for (const [rule, value] of Object.entries(config.rules)) {
      if (!SEVERITIES.has(value))
        throw new Error(
          `${filename}: invalid severity ${String(value)} for ${rule}`,
        );
    }
  }

  if (config.scope !== undefined && !SCOPES.has(config.scope)) {
    throw new Error(
      `${filename}: scope must be full, files, changed, or lines`,
    );
  }

  if (
    config.diff !== undefined &&
    typeof config.diff !== "boolean" &&
    typeof config.diff !== "string"
  ) {
    throw new Error(`${filename}: diff must be a boolean or git ref string`);
  }

  if (config.base !== undefined && typeof config.base !== "string")
    throw new Error(`${filename}: base must be a string`);

  if (config.verbose !== undefined && typeof config.verbose !== "boolean")
    throw new Error(`${filename}: verbose must be a boolean`);

  if (config.warnings !== undefined && typeof config.warnings !== "boolean")
    throw new Error(`${filename}: warnings must be a boolean`);

  if (
    config.respectInlineDisables !== undefined &&
    typeof config.respectInlineDisables !== "boolean"
  ) {
    throw new Error(`${filename}: respectInlineDisables must be a boolean`);
  }

  if (config.blocking !== undefined && !BLOCKING_LEVELS.has(config.blocking)) {
    throw new Error(`${filename}: blocking must be error, warning, or none`);
  }
}

export function effectiveSeverity(
  defaultSeverity: RuleSetting,
  ruleId: string,
  config: DoctorConfig,
): Severity | null {
  const configured = config.rules?.[ruleId] ?? defaultSeverity;

  return configured === "off" ? null : configured;
}

function configPathForWrite(root: string): string {
  const loaded = loadConfigWithSource(root);

  return loaded.filename ?? path.join(root, CONFIG_NAME);
}

export function writeConfig(
  root: string,
  update: (config: DoctorConfig) => DoctorConfig,
): string {
  const loaded = loadConfigWithSource(root);
  const next = update(structuredClone(loaded.config));
  validateConfig(next, loaded.filename ?? CONFIG_NAME);
  const filename = loaded.filename ?? configPathForWrite(root);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, `${JSON.stringify(next, null, 2)}\n`);

  return filename;
}

export function normalizeRuleSetting(value: string): RuleSetting | null {
  const normalized = value.toLowerCase();

  if (normalized === "warn") return "warning";

  if (
    normalized === "off" ||
    normalized === "error" ||
    normalized === "warning" ||
    normalized === "suggestion"
  ) {
    return normalized;
  }

  return null;
}

export function unknownCategoryMessage(value: string): string {
  return `Unknown category: ${value}. Use one of ${[...CATEGORIES].join(", ")}`;
}

export function normalizeCategory(value: string): Category | null {
  const normalized = value.toLowerCase();

  for (const category of CATEGORIES) {
    if (category.toLowerCase() === normalized) return category;
  }

  return null;
}
