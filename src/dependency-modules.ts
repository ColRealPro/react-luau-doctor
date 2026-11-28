import fs from "node:fs";
import path from "node:path";
import { moduleCleanupClass, type ModuleCleanupClass } from "./ast/cleanup-class";
import type { SyntaxNode } from "./syntax";
import {
  moduleIdentityPath,
  normalizeRequireTarget,
  projectRoot,
  requireTargetSegments,
  resolveModuleReference,
  resolveStringRequire,
  type RequireOrigin,
} from "./module-resolution";
import { parseLuauIfLoaded } from "./parser";
import type { CleanupClassSummary } from "./types";

const MODULE_SUFFIXES = [".luau", ".lua", "/init.luau", "/init.lua"];
const MAX_FORWARDS = 8;

/** A require Doctor followed outside the scanned modules, and the file it found then */
export interface DependencyLookup {
  text: string;
  absolutePath: string;
  relativePath: string;
  file: string | null;
  mtimeMs: number;
  size: number;
}

function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

const jsonByFile = new Map<string, { mtimeMs: number; size: number; value: unknown }>();

// Project files are read for every lookup, so each is parsed once per change
function readJson(file: string): unknown {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;

  const cached = jsonByFile.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;

  let value: unknown = null;

  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // A project file Rojo cannot read maps nothing either
  }

  jsonByFile.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Rojo builds a folder with a project file from the path that project names
function projectFilePath(directory: string): string | null {
  const mapped = (readJson(path.join(directory, "default.project.json")) as { tree?: { $path?: unknown } } | null)?.tree?.$path;
  return typeof mapped === "string" ? path.resolve(directory, mapped) : null;
}

// Most guesses name a folder that does not exist, so one listing per folder rules them out without probing each extension
function moduleFile(base: string, listings: Map<string, Set<string> | null>): string | null {
  const directory = path.dirname(base);
  let names = listings.get(directory);

  if (names === undefined) {
    try {
      names = new Set(fs.readdirSync(directory));
    } catch {
      names = null;
    }
    listings.set(directory, names);
  }

  const name = path.basename(base);
  if (!names || ![name, `${name}.luau`, `${name}.lua`].some((entry) => names.has(entry))) return null;

  for (const suffix of MODULE_SUFFIXES) {
    if (isFile(base + suffix)) return base + suffix;
  }

  const mapped = projectFilePath(base);
  if (!mapped) return null;
  if (/\.luau?$/i.test(mapped) && isFile(mapped)) return mapped;

  for (const suffix of MODULE_SUFFIXES.slice(2)) {
    if (isFile(mapped + suffix)) return mapped + suffix;
  }

  return null;
}

function isInsideRoot(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

// Where an instance path lands in one Rojo project tree. Nodes with $path map to files, and the
// instances below the deepest such node follow the folders under it
function projectTreeBases(segments: string[], directory: string, tree: Record<string, unknown>): string[] {
  const starts: Array<[Record<string, unknown>, string[]]> = [];

  if (segments[0] === "game") {
    starts.push([tree, segments.slice(segments[1] === "GetService" ? 2 : 1)]);
  } else {
    const visit = (node: Record<string, unknown>): void => {
      for (const [name, child] of Object.entries(node)) {
        if (name.startsWith("$") || !isObject(child)) continue;
        if (name === segments[0]) starts.push([child, segments.slice(1)]);
        visit(child);
      }
    };
    visit(tree);
  }

  const bases: string[] = [];

  for (const [start, rest] of starts) {
    let node: Record<string, unknown> = start;
    let base: string | null = null;
    let consumed = 0;

    for (let index = 0; ; index += 1) {
      if (typeof node.$path === "string") {
        base = path.resolve(directory, node.$path);
        consumed = index;
      }

      const child = rest[index] === undefined || rest[index]!.startsWith("$") ? undefined : node[rest[index]!];
      if (!isObject(child)) break;
      node = child;
    }

    if (base) bases.push(path.join(base, ...rest.slice(consumed)));
  }

  return bases;
}

function projectFileBases(segments: string[], root: string): string[] {
  let names: string[];

  try {
    names = fs.readdirSync(root).filter((name) => name.endsWith(".project.json"));
  } catch {
    return [];
  }

  return names
    .sort((left, right) => Number(right === "default.project.json") - Number(left === "default.project.json"))
    .flatMap((name) => {
      const tree = (readJson(path.join(root, name)) as { tree?: unknown } | null)?.tree;
      return isObject(tree) ? projectTreeBases(segments, root, tree) : [];
    });
}

function candidateBases(text: string, origin: RequireOrigin, root: string): string[] {
  const quoted = text.trim().match(/^["'`]([^"'`]+)["'`]$/)?.[1];

  if (quoted !== undefined) {
    const resolved = resolveStringRequire(quoted, origin);
    return resolved ? [path.join(root, resolved)] : [];
  }

  const segments = requireTargetSegments(text);

  if (segments[0] === "script") {
    let current = moduleIdentityPath(origin.relativePath);
    let index = 1;

    for (; segments[index] === "Parent"; index += 1) current = path.posix.dirname(current);

    return [path.join(root, current, ...segments.slice(index))];
  }

  // Without a project file that maps the path, same-named folders above the module are the usual layout.
  // Longer matches come first, and a lone name could be any file, so it never counts
  const bases = projectFileBases(segments, root);
  const stop = path.resolve(root);
  const directories: string[] = [];

  for (let directory = path.dirname(path.resolve(origin.absolutePath)); ; directory = path.dirname(directory)) {
    directories.push(directory);
    if (directory === stop || path.dirname(directory) === directory) break;
  }

  for (let start = 0; start < segments.length - 1; start += 1) {
    for (const directory of directories) bases.push(path.join(directory, ...segments.slice(start)));
  }

  return bases;
}

/** Finds the file a require loads when it misses every scanned module, such as an installed package */
export function resolveDependencyModule(text: string, origin: RequireOrigin): string | null {
  const root = projectRoot(origin);
  if (!root) return null;

  const self = path.resolve(origin.absolutePath);
  const listings = new Map<string, Set<string> | null>();

  for (const base of candidateBases(text, origin, root)) {
    const file = moduleFile(base, listings);
    if (file && file !== self && isInsideRoot(root, file)) return file;
  }

  return null;
}

// Each process records what it looked up, and workers hand theirs back with their results
const lookups = new Map<string, DependencyLookup>();

function lookupKey(lookup: { text: string; absolutePath: string }): string {
  return `${lookup.absolutePath}\0${lookup.text}`;
}

function fileStamp(file: string | null): { mtimeMs: number; size: number } {
  const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
  return { mtimeMs: stat?.mtimeMs ?? 0, size: stat?.size ?? 0 };
}

function recordLookup(text: string, origin: RequireOrigin, file: string | null): void {
  const lookup = { text, absolutePath: origin.absolutePath, relativePath: origin.relativePath, file, ...fileStamp(file) };
  lookups.set(lookupKey(lookup), lookup);
}

export function takeDependencyLookups(): DependencyLookup[] {
  const taken = [...lookups.values()];
  lookups.clear();
  return taken;
}

export function mergeDependencyLookups(other: DependencyLookup[] | undefined): void {
  for (const lookup of other ?? []) lookups.set(lookupKey(lookup), lookup);
}

/** Later lists win, since they looked more recently */
export function combineDependencyLookups(...lists: DependencyLookup[][]): DependencyLookup[] {
  const combined = new Map<string, DependencyLookup>();
  for (const lookup of lists.flat()) combined.set(lookupKey(lookup), lookup);
  return [...combined.values()];
}

/** Whether every require still finds the same file, unchanged, including ones that found nothing before */
export function dependencyLookupsUnchanged(previous: DependencyLookup[]): boolean {
  return previous.every((lookup) => {
    const file = resolveDependencyModule(lookup.text, lookup);
    if (file !== lookup.file) return false;

    const stamp = fileStamp(file);
    return stamp.mtimeMs === lookup.mtimeMs && stamp.size === lookup.size;
  });
}

// Packages can be large, and only a module that builds instances or returns a require is worth parsing
function mayExportClass(source: string): boolean {
  if (source.includes("setmetatable")) return true;

  const returned = [...source.matchAll(/^\s*return\s*\(?\s*([A-Za-z_][A-Za-z0-9_]*)/gm)].at(-1)?.[1];
  if (!returned) return false;

  return returned === "require" || new RegExp(`\\blocal\\s+${returned}\\s*(?::[^=]+)?=\\s*require\\s*\\(`).test(source);
}

const classesByFile = new Map<string, { mtimeMs: number; size: number; result: ModuleCleanupClass }>();

function fileCleanupClass(file: string): ModuleCleanupClass | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;

  const cached = classesByFile.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result;

  const source = fs.readFileSync(file, "utf8");
  let result: ModuleCleanupClass = { summary: null, forward: null };

  if (mayExportClass(source)) {
    const tree = parseLuauIfLoaded(source);
    if (!tree) return null;
    result = moduleCleanupClass(tree.rootNode);
  }
  classesByFile.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, result });

  return result;
}

/** Reads the class a module outside the scan exports, following re-exports such as Wally's link files */
export function dependencyCleanupClass(text: string, origin: RequireOrigin): CleanupClassSummary | null {
  const root = projectRoot(origin);
  if (!root) return null;

  let target = text;
  let from = origin;

  for (let step = 0; step < MAX_FORWARDS; step += 1) {
    const file = resolveDependencyModule(target, from);
    recordLookup(target, from, file);

    const module = file && fileCleanupClass(file);
    if (!file || !module) return null;
    if (module.summary || !module.forward) return module.summary;

    target = module.forward;
    from = { absolutePath: file, relativePath: path.relative(root, file).split(path.sep).join("/") };
  }

  return null;
}

/**
 * The class a scanned module exports. A re-export of another scanned module names that module's id, which
 * is settled once every summary exists, and a re-export of anything else is read from its file
 */
export function scannedModuleCleanupClass(
  syntaxRoot: SyntaxNode,
  origin: RequireOrigin,
  moduleAliases: Map<string, string>,
): { cleanupClass?: CleanupClassSummary; cleanupForward?: string } {
  const module = moduleCleanupClass(syntaxRoot);
  if (module.summary) return { cleanupClass: module.summary };
  if (!module.forward) return {};

  // A wrapper named like its package can match itself by name, so that match means the require leaves the scan
  const self = origin.relativePath.split(path.sep).join("/").toLowerCase();
  const aliased = resolveModuleReference(normalizeRequireTarget(module.forward, origin), moduleAliases);
  if (aliased && aliased !== self) return { cleanupForward: aliased };

  const dependency = dependencyCleanupClass(module.forward, origin);
  return dependency ? { cleanupClass: dependency } : {};
}
