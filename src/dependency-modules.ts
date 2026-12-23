import fs from "node:fs";
import path from "node:path";
import { moduleCleanupClass, type ModuleCleanupClass } from "./ast/cleanup-class";
import { createRuleContext } from "./ast/context";
import { buildReactModel } from "./ast/react-model";
import type { SyntaxNode } from "./syntax";
import {
  moduleKeys,
  moduleIdentityPath,
  normalizeRequireTarget,
  projectRoot,
  requireTargetSegments,
  resolveModuleReference,
  resolveStringRequire,
  type RequireOrigin,
} from "./module-resolution";
import { parseLuauIfLoaded } from "./parser";
import type { CleanupClassSummary, ProjectModel, RuleContext } from "./types";

const MODULE_SUFFIXES = [".luau", ".lua", "/init.luau", "/init.lua"];
const MAX_FORWARDS = 8;

/** A require Doctor followed outside the scanned modules, and the file it found then */
interface FileStamp {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

export interface DependencyLookup extends FileStamp {
  text: string;
  absolutePath: string;
  relativePath: string;
  file: string | null;
}

function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

const jsonByFile = new Map<string, FileStamp & { value: unknown }>();

// Project files are read for every lookup, so each is parsed once per change
function readJson(file: string): unknown {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;

  const cached = jsonByFile.get(file);
  if (cached && sameStamp(cached, stat)) return cached.value;

  let value: unknown = null;

  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // A project file Rojo cannot read maps nothing either
  }

  jsonByFile.set(file, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, value });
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

function namesIn(directory: string): Set<string> | null {
  let names = listings.get(directory);

  if (names === undefined) {
    try {
      names = new Set(fs.readdirSync(directory));
    } catch {
      names = null;
    }
    listings.set(directory, names);
  }

  return names;
}

// Most guesses name a folder that does not exist, so one listing per folder rules them out without probing each extension
function moduleFile(base: string): string | null {
  const names = namesIn(path.dirname(base));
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
  return [...(namesIn(root) ?? [])]
    .filter((name) => name.endsWith(".project.json"))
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

    for (let index = 1; index < segments.length; index += 1) {
      const segment = segments[index]!;

      if (segment === "Parent") {
        current = path.posix.dirname(current);
      } else if (segment === "FindFirstAncestor") {
        const name = segments[(index += 1)];
        do current = path.posix.dirname(current);
        while (current !== "." && path.posix.basename(current) !== name);
        if (current === ".") return [];
      } else if (segment !== "FindFirstChild" && segment !== "WaitForChild") {
        current = path.posix.join(current, segment);
      }
    }

    return [path.join(root, current)];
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

// Scanning only `src` still leaves its packages beside it, so requires are followed from the Rojo project's folder
function dependencyRoot(origin: RequireOrigin): string | null {
  const scanned = projectRoot(origin);
  if (!scanned) return null;

  const known = rootsByScan.get(scanned);
  if (known) return known;

  let root = scanned;
  for (let directory = path.resolve(scanned); ; directory = path.dirname(directory)) {
    if (isFile(path.join(directory, "default.project.json"))) {
      root = directory;
      break;
    }
    if (path.dirname(directory) === directory) break;
  }

  rootsByScan.set(scanned, root);
  return root;
}

// Many rules ask about the same requires, so what one pass found on disk is kept until the next one starts
const rootsByScan = new Map<string, string>();
const filesByRequire = new Map<string, string | null>();
const listings = new Map<string, Set<string> | null>();

/** Makes the next lookup read the disk again */
export function forgetFoundModules(): void {
  rootsByScan.clear();
  filesByRequire.clear();
  listings.clear();
}

function originIn(root: string, file: string): RequireOrigin {
  return { absolutePath: file, relativePath: path.relative(root, file).split(path.sep).join("/") };
}

/** Finds the file a require loads when it misses every scanned module, such as an installed package */
export function resolveDependencyModule(text: string, origin: RequireOrigin): string | null {
  const root = dependencyRoot(origin);
  if (!root) return null;

  const key = lookupKey({ text, absolutePath: origin.absolutePath });
  const known = filesByRequire.get(key);
  if (known !== undefined) return known;

  const self = path.resolve(origin.absolutePath);
  let found: string | null = null;

  for (const base of candidateBases(text, originIn(root, self), root)) {
    const file = moduleFile(base);
    if (!file || file === self || !isInsideRoot(root, file)) continue;
    found = file;
    break;
  }

  filesByRequire.set(key, found);
  return found;
}

// Each process records what it looked up, and workers hand theirs back with their results
const lookups = new Map<string, DependencyLookup>();

function lookupKey(lookup: { text: string; absolutePath: string }): string {
  return `${lookup.absolutePath}\0${lookup.text}`;
}

function fileStamp(file: string | null): FileStamp {
  const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
  return { mtimeMs: stat?.mtimeMs ?? 0, ctimeMs: stat?.ctimeMs ?? 0, size: stat?.size ?? 0 };
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.size === right.size;
}

function recordLookup(text: string, origin: RequireOrigin, file: string | null): void {
  const lookup = { text, absolutePath: origin.absolutePath, relativePath: origin.relativePath, file, ...fileStamp(file) };
  lookups.set(lookupKey(lookup), lookup);
}

export function takeDependencyLookups(): DependencyLookup[] {
  const taken = [...lookups.values()];
  lookups.clear();
  forgetFoundModules();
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
    return file === lookup.file && sameStamp(fileStamp(file), lookup);
  });
}

// Packages can be large, and only a module that builds instances or returns a require is worth parsing
function mayExportClass(source: string): boolean {
  if (source.includes("setmetatable")) return true;

  const returned = [...source.matchAll(/^\s*return\s*\(?\s*([A-Za-z_][A-Za-z0-9_]*)/gm)].at(-1)?.[1];
  if (!returned) return false;

  return returned === "require" || new RegExp(`\\blocal\\s+${returned}\\s*(?::[^=]+)?=\\s*require\\s*\\(`).test(source);
}

const classesByFile = new Map<string, FileStamp & { result: ModuleCleanupClass }>();

function fileCleanupClass(file: string): ModuleCleanupClass | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;

  const cached = classesByFile.get(file);
  if (cached && sameStamp(cached, stat)) return cached.result;

  const source = fs.readFileSync(file, "utf8");
  let result: ModuleCleanupClass = { summary: null, forward: null };

  if (mayExportClass(source)) {
    const tree = parseLuauIfLoaded(source);
    if (!tree) return null;
    result = moduleCleanupClass(tree.rootNode);
  }
  classesByFile.set(file, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, result });

  return result;
}

/** Reads the class a module outside the scan exports, following re-exports such as Wally's link files */
export function dependencyCleanupClass(text: string, origin: RequireOrigin): CleanupClassSummary | null {
  const root = dependencyRoot(origin);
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
    from = originIn(root, file);
  }

  return null;
}

const contextsByProject = new WeakMap<ProjectModel, Map<string, FileStamp & { context: RuleContext }>>();

// A changed scanned module refreshes the files whose requires name it, so only other files need a lookup
function isTrackedRequire(written: string, from: RuleContext, origin: RequireOrigin): boolean {
  const { sourceEffects } = from.project;
  const module = sourceEffects.get(moduleKeys(origin.relativePath)[0]!);
  return module !== undefined && module === resolveModuleReference(normalizeRequireTarget(written, from), sourceEffects);
}

/** Parses the module a require loads, whether or not the scan covers it. `text` is the target with its locals written out */
export function requiredModuleContext(written: string, text: string, from: RuleContext): RuleContext | null {
  const root = dependencyRoot(from);
  const scannedRoot = projectRoot(from);
  if (!root || !scannedRoot) return null;

  const file = resolveDependencyModule(text, from);
  const origin = file && originIn(isInsideRoot(scannedRoot, file) ? scannedRoot : root, file);

  if (!origin || !isTrackedRequire(written, from, origin)) recordLookup(text, from, file);
  if (!origin) return null;

  let contexts = contextsByProject.get(from.project);
  if (!contexts) {
    contexts = new Map();
    contextsByProject.set(from.project, contexts);
  }

  const stamp = fileStamp(file);
  const cached = contexts.get(file);
  if (cached && sameStamp(cached, stamp)) return cached.context;

  const source = fs.readFileSync(file, "utf8");
  const tree = parseLuauIfLoaded(source);
  if (!tree || tree.rootNode.hasError) return null;

  const context = createRuleContext({
    ...origin,
    source,
    tree,
    root: tree.rootNode,
    model: buildReactModel(tree.rootNode, from.project, origin),
    project: from.project,
  });
  contexts.set(file, { ...stamp, context });

  return context;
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
