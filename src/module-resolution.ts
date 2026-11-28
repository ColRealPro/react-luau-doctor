import fs from "node:fs";
import path from "node:path";
import { parse as parseJsonc } from "jsonc-parser";

export interface ModuleIdentity {
  id: string;
  keys: string[];
}

/** The module a require runs in, which decides what relative paths and aliases mean */
export interface RequireOrigin {
  absolutePath: string;
  relativePath: string;
}

function normalizeRelative(value: string): string {
  return value.split(path.sep).join("/");
}

function pathSegments(relativePath: string): string[] {
  let normalized = normalizeRelative(relativePath).replace(/\.(?:lua|luau)$/i, "");
  if (normalized.endsWith("/init")) normalized = normalized.slice(0, -"/init".length);
  return normalized.split("/").filter(Boolean);
}

// Suffix keys can match deeper files too, so only this key names one file for certain
function anchoredKey(segments: string[]): string {
  return `^${segments.join(".").toLowerCase()}`;
}

export function moduleKeys(relativePath: string): string[] {
  const full = pathSegments(relativePath);
  const segments = full[0]?.toLowerCase() === "src" ? full.slice(1) : full;

  const keys = new Set<string>([anchoredKey(full)]);
  for (let index = 0; index < segments.length; index += 1) {
    const suffix = segments.slice(index).join(".").toLowerCase();
    if (suffix) keys.add(suffix);
  }
  return [...keys];
}

// Quoted text is one path or instance name, so `["react-ripple"]` is not `react` then `ripple`
export function requireTargetSegments(text: string): string[] {
  const segments: string[] = [];

  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`|[A-Za-z_][A-Za-z0-9_]*/g)) {
    const quoted = match[1] ?? match[2] ?? match[3];

    if (quoted === undefined) {
      segments.push(match[0]);
      continue;
    }

    for (const part of quoted.split("/")) {
      const name = part.replace(/^@/, "").replace(/\.luau?$/i, "");
      if (name && name !== "." && name !== "..") segments.push(name);
    }
  }

  return segments;
}

const luauAliasesByDirectory = new Map<string, Map<string, string>>();

export function clearLuauConfigCache(): void {
  luauAliasesByDirectory.clear();
}

function readLuauAliases(directory: string): Map<string, string> {
  const aliases = new Map<string, string>();
  let raw: unknown;

  try {
    raw = parseJsonc(fs.readFileSync(path.join(directory, ".luaurc"), "utf8"))?.aliases;
  } catch {
    return aliases;
  }

  if (!raw || typeof raw !== "object") return aliases;

  for (const [name, value] of Object.entries(raw)) {
    // Home-relative and alias-chained paths cannot point inside the scanned project
    if (typeof value !== "string" || /^[~@]/.test(value)) continue;
    aliases.set(name.toLowerCase(), path.resolve(directory, value));
  }

  return aliases;
}

// Luau merges every .luaurc above a module, and the nearest one wins
function luauAliases(directory: string): Map<string, string> {
  const cached = luauAliasesByDirectory.get(directory);
  if (cached) return cached;

  const parent = path.dirname(directory);
  const merged = new Map(parent === directory ? [] : luauAliases(parent));

  for (const [name, target] of readLuauAliases(directory)) merged.set(name, target);

  luauAliasesByDirectory.set(directory, merged);
  return merged;
}

// Every alias the given modules can see, so cached results notice a changed .luaurc
export function luauAliasFingerprint(absolutePaths: string[]): string {
  clearLuauConfigCache();

  const directories = [...new Set(absolutePaths.map((file) => path.dirname(path.resolve(file))))].sort();

  return JSON.stringify(directories.map((directory) => [directory, [...luauAliases(directory)]]));
}

export function moduleIdentityPath(relativePath: string): string {
  return normalizeRelative(relativePath)
    .replace(/\.(?:lua|luau)$/i, "")
    .replace(/\/init$/i, "");
}

export function projectRoot(origin: RequireOrigin): string | null {
  const absolute = normalizeRelative(path.resolve(origin.absolutePath));
  const relative = normalizeRelative(origin.relativePath);

  if (absolute.toLowerCase() === relative.toLowerCase() || !absolute.endsWith(`/${relative}`))
    return null;

  return absolute.slice(0, -relative.length - 1);
}

export function resolveStringRequire(value: string, origin: RequireOrigin): string | null {
  const identity = moduleIdentityPath(origin.relativePath);

  if (value.startsWith("./") || value.startsWith("../"))
    return path.posix.join(path.posix.dirname(identity), value);

  if (!value.startsWith("@")) return null;

  const [alias, ...rest] = value.slice(1).split("/");

  if (alias.toLowerCase() === "self") return path.posix.join(identity, ...rest);

  const root = projectRoot(origin);
  if (!root) return null;

  const target = luauAliases(path.dirname(path.resolve(origin.absolutePath))).get(alias.toLowerCase());
  if (!target) return null;

  return path.posix.join(normalizeRelative(path.relative(root, target)), ...rest);
}

function resolveInstanceRequire(text: string, origin: RequireOrigin): string | null {
  const match = text.match(/^script((?:\s*\.\s*Parent)*)((?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)$/);
  if (!match) return null;

  let current = moduleIdentityPath(origin.relativePath);
  const parents = match[1].match(/Parent/g)?.length ?? 0;

  for (let index = 0; index < parents; index += 1) current = path.posix.dirname(current);

  return path.posix.join(current, ...(match[2].match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []));
}

function exactModuleKey(text: string, origin: RequireOrigin): string | null {
  const trimmed = text.trim();
  const quoted = trimmed.match(/^["'`]([^"'`]+)["'`]$/)?.[1];
  const resolved = quoted !== undefined
    ? resolveStringRequire(quoted, origin)
    : resolveInstanceRequire(trimmed, origin);

  if (!resolved || resolved === ".." || resolved.startsWith("../")) return null;

  const segments = pathSegments(resolved);
  return segments.length > 0 ? anchoredKey(segments) : null;
}

export function normalizeRequireTarget(text: string, origin?: RequireOrigin): string {
  return (origin && exactModuleKey(text, origin)) || requireTargetSegments(text).join(".").toLowerCase();
}

/**
 * Builds feature aliases only when an alias uniquely identifies one module in
 * the entire project. This prevents basename collisions and overlapping names
 * when one module name is merely a suffix of another or when multiple
 * directories contain modules with the same basename.
 */
export function buildUniqueFeatureAliases<T>(
  modules: ModuleIdentity[],
  featureByModuleId: Map<string, T>,
): Map<string, T> {
  const owners = new Map<string, Set<string>>();
  for (const module of modules) {
    for (const key of module.keys) {
      const ids = owners.get(key) ?? new Set<string>();
      ids.add(module.id);
      owners.set(key, ids);
    }
  }

  const aliases = new Map<string, T>();
  for (const module of modules) {
    const value = featureByModuleId.get(module.id);
    if (value === undefined) continue;
    for (const key of module.keys) {
      const ids = owners.get(key);
      if (ids?.size === 1 && ids.has(module.id)) aliases.set(key, value);
    }
  }
  return aliases;
}

export function resolveModuleReference<T>(target: string, aliases: Map<string, T>): T | null {
  // Module aliases are segment suffixes (for example `foo.bar` and `bar`).
  // Walk those suffixes directly instead of scanning every alias in the project
  // for every require expression. The first hit is necessarily the longest one.
  if (aliases.has(target)) return aliases.get(target)!;

  // Rojo can map instance paths away from their files, so an anchored miss falls back to suffixes
  let candidate = target.replace(/^\^/, "");
  while (true) {
    if (aliases.has(candidate)) return aliases.get(candidate)!;
    const separator = candidate.indexOf(".");
    if (separator < 0) return null;
    candidate = candidate.slice(separator + 1);
  }
}
