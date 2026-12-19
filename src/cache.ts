import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  combineDependencyLookups,
  dependencyLookupsUnchanged,
  takeDependencyLookups,
  type DependencyLookup,
} from "./dependency-modules";
import { luauAliasFingerprint } from "./module-resolution";
import type { CachedSourceEffectModule } from "./project-effects";

import type {
  ComponentExportSummary,
  Diagnostic,
  CleanupClassSummary,
  BindingReturnSummary,
  HookReturnSummary,
  ProjectModel,
  ScanFileInput,
  SourceEffectModuleSummary,
  SourceEffectStep,
} from "./types";

const MAX_CACHED_REPORTS = 8;

interface CachedFileState {
  size?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  hash: string;
  isReactFile?: boolean;
}

interface SerializedSourceEffectSummary {
  hookReturn?: HookReturnSummary;
  bindingReturn?: BindingReturnSummary;
  cleanupClass?: CleanupClassSummary;
  cleanupForward?: string;
  effectfulMembers: string[];
  effectTraces?: Array<[string, SourceEffectStep[]]>;
  receiverTraces?: Array<[string, SourceEffectStep[]]>;
  effectfulExport: boolean;
  mutatingMembers: string[];
  mutatingExportParameters: number[];
  mutatingMemberParameters: Array<[string, number[]]>;
  localMutatingParameters: Array<[string, number[]]>;
  instanceFactories: string[];
}

interface SerializedProjectModel {
  memoizedModules: Array<[string, "shallow" | "custom"]>;

  bindingCandidateHooks: Array<
    [
      string,
      ProjectModel["bindingCandidateHooks"] extends Map<string, infer V>
        ? V
        : never,
    ]
  >;

  externalCallbackModules: Array<
    [
      string,
      ProjectModel["externalCallbackModules"] extends Map<string, infer V>
        ? V
        : never,
    ]
  >;

  bindingApiAlternatives: Array<[string, string]>;
  bindingCompatibleComponentProps: Array<[string, string[]]>;
  staticIterationTables: Array<[string, string[]]>;
  loadTimeModuleFields: Array<[string, string[]]>;

  conditionalHookModes: Array<
    [
      string,
      ProjectModel["conditionalHookModes"] extends Map<string, infer V>
        ? V
        : never,
    ]
  >;

  reactHookModules: Array<[string, boolean]>;
  componentExports?: Array<[string, ComponentExportSummary]>;
  snapshotHooks?: Array<[string, string]>;
  sourceEffects: Array<[string, SerializedSourceEffectSummary]>;
}

export interface CachedReportData {
  unverifiedFiles?: string[];
  scannedFiles: number;
  candidateFiles: number;
  diagnostics: Diagnostic[];
}

interface CachedReportEntry extends CachedReportData {
  lastUsedAt: number;
}

interface ProjectCachePayload {
  analyzerHash: string;
  root: string;
  fingerprint: string;
  luauAliases?: string;
  /** Requires that went outside the scanned modules, which nothing in the scan itself can show changing */
  dependencyLookups?: DependencyLookup[];
  files: Record<string, CachedFileState>;
  projectModel?: SerializedProjectModel;
  effectModules?: Record<string, CachedSourceEffectModule>;
  reports?: Record<string, CachedReportEntry>;
  lastUsedAt: number;
}

export interface ProjectCacheSession {
  namespace: string;
  enabled: boolean;
  root: string;
  filename: string | null;
  fingerprint: string;
  luauAliases: string;
  /** Lookups the reused results still depend on, kept alongside the ones this scan makes */
  dependencyLookups: DependencyLookup[];
  files: Record<string, CachedFileState>;
  sources: Map<string, string>;
  previous: ProjectCachePayload | null;
  exact: boolean;
  effectModules?: Record<string, CachedSourceEffectModule>;
}

function normalizeRelative(value: string): string {
  return value.split(path.sep).join("/");
}

function hashText(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

const analyzerHashes = new Map<string, string>();

function hashAnalyzerFile(
  hash: crypto.Hash,
  root: string,
  filename: string,
): void {
  if (!fs.existsSync(filename)) return;

  hash.update(normalizeRelative(path.relative(root, filename)));
  hash.update("\0");
  hash.update(fs.readFileSync(filename));
  hash.update("\0");
}

function sourceFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];

  const files: string[] = [];

  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);

    if (entry.isDirectory()) files.push(...sourceFiles(filename));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(filename);
  }

  return files;
}

function currentAnalyzerHash(namespace = "cli"): string {
  const existing = analyzerHashes.get(namespace);

  if (existing) return existing;

  const hash = crypto.createHash("sha256");

  let packageRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );

  let bundledCli: string | null = null;

  try {
    const entrypoint = process.argv[1]
      ? fs.realpathSync(process.argv[1])
      : null;

    if (
      entrypoint &&
      path.basename(entrypoint) === "cli.js" &&
      path.basename(path.dirname(entrypoint)) === "dist"
    ) {
      bundledCli = entrypoint;
      packageRoot = path.dirname(path.dirname(entrypoint));
    }
  } catch {
    // Source execution and tests may not have a filesystem-backed CLI entrypoint.
  }

  if (namespace !== "cli") {
    const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
    hashAnalyzerFile(hash, runtimeDir, path.join(runtimeDir, "server.js"));
    hashAnalyzerFile(hash, runtimeDir, path.join(runtimeDir, "deep-worker.js"));
  } else if (bundledCli) {
    hashAnalyzerFile(hash, packageRoot, bundledCli);

    hashAnalyzerFile(
      hash,
      packageRoot,
      path.join(path.dirname(bundledCli), "scan-worker.js"),
    );
  } else {
    for (const filename of sourceFiles(path.join(packageRoot, "src")).sort()) {
      hashAnalyzerFile(hash, packageRoot, filename);
    }
  }

  hashAnalyzerFile(hash, packageRoot, path.join(packageRoot, "package.json"));

  hashAnalyzerFile(
    hash,
    packageRoot,
    path.join(packageRoot, "vendor", "luau-parser.wasm"),
  );

  const result = hash.digest("hex");
  analyzerHashes.set(namespace, result);

  return result;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)]),
    );
  }

  return value;
}

export function stableCacheKey(value: unknown): string {
  return hashText(JSON.stringify(stableValue(value))).slice(0, 24);
}

export function cacheBaseDirectory(): string {
  if (process.env.REACT_LUAU_DOCTOR_CACHE_DIR)
    return path.resolve(process.env.REACT_LUAU_DOCTOR_CACHE_DIR);

  if (process.platform === "win32") {
    const base =
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");

    return path.join(base, "react-luau-doctor", "Cache");
  }

  if (process.platform === "darwin")
    return path.join(os.homedir(), "Library", "Caches", "react-luau-doctor");

  return path.join(
    process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"),
    "react-luau-doctor",
  );
}

function projectCacheFilename(root: string, namespace = "cli"): string {
  const canonical =
    process.platform === "win32"
      ? path.resolve(root).toLowerCase()
      : path.resolve(root);

  return path.join(
    cacheBaseDirectory(),
    `${namespace === "cli" ? "project" : `project-${namespace}`}-${hashText(canonical).slice(0, 24)}.json`,
  );
}

function readPayload(
  filename: string,
  root: string,
  namespace = "cli",
): ProjectCachePayload | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(filename, "utf8"),
    ) as ProjectCachePayload;

    if (
      parsed.analyzerHash !== currentAnalyzerHash(namespace) ||
      path.resolve(parsed.root) !== path.resolve(root) ||
      !parsed.files ||
      typeof parsed.fingerprint !== "string"
    )
      return null;

    return parsed;
  } catch {
    return null;
  }
}

function writePayload(filename: string, payload: ProjectCachePayload): void {
  try {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(payload));
    fs.renameSync(temporary, filename);
  } catch {
    // Caching is an optimization. A read-only or unavailable cache directory must
    // never prevent the analyzer from running.
  }
}

function fileStateMatches(
  previous: CachedFileState | undefined,
  stat: fs.Stats,
): boolean {
  return Boolean(
    previous &&
    previous.size === stat.size &&
    previous.mtimeMs === stat.mtimeMs &&
    previous.ctimeMs === stat.ctimeMs &&
    previous.hash,
  );
}

// Reading files one at a time is several times slower on Windows, where each
// file system call has a high fixed cost
const FILE_READ_CONCURRENCY = 64;

export interface DiskFile {
  stat: fs.Stats;
  source?: string;
  hash?: string;
}

export async function prepareProjectCache(
  root: string,
  candidates: ScanFileInput[],
  enabled = true,
  onProgress?: (current: number, total: number, file?: string) => void,
  namespace = "cli",
  // Reads shared with another pass over the same files, keyed by absolute path
  diskFiles?: Map<string, DiskFile | null>,
): Promise<ProjectCacheSession> {
  const cacheEnabled =
    enabled && process.env.REACT_LUAU_DOCTOR_DISABLE_CACHE !== "1";

  const filename = cacheEnabled ? projectCacheFilename(root, namespace) : null;
  const luauAliases = hashText(luauAliasFingerprint(candidates.map((candidate) => candidate.absolutePath)));
  const stored = filename ? readPayload(filename, root, namespace) : null;

  // Lookups left from an earlier scan in this process belong to that scan
  takeDependencyLookups();

  // Requires resolve through .luaurc and through files outside the scan, so nothing cached survives a change to either
  const previous =
    stored?.luauAliases === luauAliases && dependencyLookupsUnchanged(stored.dependencyLookups ?? [])
      ? stored
      : null;
  const files: Record<string, CachedFileState> = {};
  const sources = new Map<string, string>();
  const fingerprintParts: string[] = [];

  onProgress?.(0, candidates.length);

  const relativePaths = candidates.map((candidate) =>
    normalizeRelative(
      candidate.relativePath ?? path.relative(root, candidate.absolutePath),
    ),
  );

  const disk = new Array<DiskFile | null>(candidates.length).fill(null);
  let completed = 0;
  let next = 0;

  const readNext = async (): Promise<void> => {
    while (next < candidates.length) {
      const index = next;
      next += 1;

      const candidate = candidates[index];

      if (candidate.source === undefined && diskFiles?.has(candidate.absolutePath)) {
        disk[index] = diskFiles.get(candidate.absolutePath)!;
      } else if (candidate.source === undefined) {
        try {
          const stat = await fs.promises.stat(candidate.absolutePath);

          disk[index] = fileStateMatches(previous?.files[relativePaths[index]], stat)
            ? { stat }
            : { stat, source: await fs.promises.readFile(candidate.absolutePath, "utf8") };
        } catch {
          disk[index] = null;
        }

        diskFiles?.set(candidate.absolutePath, disk[index]);
      }

      completed += 1;
      onProgress?.(completed, candidates.length, relativePaths[index]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(FILE_READ_CONCURRENCY, candidates.length) }, readNext));

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const relativePath = relativePaths[index];
    const previousState = previous?.files[relativePath];
    let state: CachedFileState;

    if (candidate.source !== undefined) {
      const hash = hashText(candidate.source);
      sources.set(relativePath, candidate.source);

      state = {
        hash,

        isReactFile:
          previousState?.hash === hash ? previousState.isReactFile : undefined,
      };
    } else {
      const file = disk[index];

      if (!file) continue;

      if (file.source === undefined) {
        state = { ...previousState! };
      } else {
        const hash = (file.hash ??= hashText(file.source));
        sources.set(relativePath, file.source);

        state = {
          size: file.stat.size,
          mtimeMs: file.stat.mtimeMs,
          ctimeMs: file.stat.ctimeMs,
          hash,

          isReactFile:
            previousState?.hash === hash
              ? previousState.isReactFile
              : undefined,
        };
      }
    }

    files[relativePath] = state;
    fingerprintParts.push(`${relativePath}\0${state.hash}`);
  }

  const fingerprint = hashText(fingerprintParts.join("\0"));

  return {
    namespace,
    enabled: cacheEnabled,
    root,
    filename,
    fingerprint,
    luauAliases,
    dependencyLookups: previous?.dependencyLookups ?? [],
    files,
    sources,
    previous,
    exact: Boolean(previous && previous.fingerprint === fingerprint),
  };
}

export function materializeProjectCandidates(
  session: ProjectCacheSession,
  candidates: ScanFileInput[],
): ScanFileInput[] {
  return candidates.map((candidate) => {
    if (candidate.source !== undefined) return candidate;

    const relativePath = normalizeRelative(
      candidate.relativePath ??
        path.relative(session.root, candidate.absolutePath),
    );

    const cachedSource = session.sources.get(relativePath);

    if (cachedSource !== undefined)
      return { ...candidate, relativePath, source: cachedSource };

    try {
      const source = fs.readFileSync(candidate.absolutePath, "utf8");
      session.sources.set(relativePath, source);

      return { ...candidate, relativePath, source };
    } catch {
      return { ...candidate, relativePath };
    }
  });
}

function serializeSourceEffect(
  summary: SourceEffectModuleSummary,
): SerializedSourceEffectSummary {
  return {
    hookReturn: summary.hookReturn,
    bindingReturn: summary.bindingReturn,
    cleanupClass: summary.cleanupClass,
    cleanupForward: summary.cleanupForward,
    effectfulMembers: [...summary.effectfulMembers].sort(),
    effectTraces: [...(summary.effectTraces ?? [])].sort(([left], [right]) => left.localeCompare(right)),
    receiverTraces: [...(summary.receiverTraces ?? [])].sort(([left], [right]) => left.localeCompare(right)),
    effectfulExport: summary.effectfulExport,
    mutatingMembers: [...summary.mutatingMembers].sort(),

    mutatingExportParameters: [...summary.mutatingExportParameters].sort(
      (a, b) => a - b,
    ),

    mutatingMemberParameters: [...summary.mutatingMemberParameters]
      .map(
        ([name, indexes]) =>
          [name, [...indexes].sort((a, b) => a - b)] as [string, number[]],
      )
      .sort(([left], [right]) => left.localeCompare(right)),

    localMutatingParameters: [...summary.localMutatingParameters]
      .map(
        ([name, indexes]) =>
          [name, [...indexes].sort((a, b) => a - b)] as [string, number[]],
      )
      .sort(([left], [right]) => left.localeCompare(right)),

    instanceFactories: [...summary.instanceFactories].sort(),
  };
}

function deserializeSourceEffect(
  summary: SerializedSourceEffectSummary,
): SourceEffectModuleSummary {
  return {
    hookReturn: summary.hookReturn,
    bindingReturn: summary.bindingReturn,
    cleanupClass: summary.cleanupClass,
    cleanupForward: summary.cleanupForward,
    effectfulMembers: new Set(summary.effectfulMembers),
    effectTraces: new Map(summary.effectTraces ?? []),
    receiverTraces: new Map(summary.receiverTraces ?? []),
    effectfulExport: summary.effectfulExport,
    mutatingMembers: new Set(summary.mutatingMembers ?? []),
    mutatingExportParameters: new Set(summary.mutatingExportParameters ?? []),

    mutatingMemberParameters: new Map(
      (summary.mutatingMemberParameters ?? []).map(([name, indexes]) => [
        name,
        new Set(indexes),
      ]),
    ),

    localMutatingParameters: new Map(
      (summary.localMutatingParameters ?? []).map(([name, indexes]) => [
        name,
        new Set(indexes),
      ]),
    ),

    instanceFactories: new Set(summary.instanceFactories),
  };
}

export function serializeProjectModel(
  project: ProjectModel,
): SerializedProjectModel {
  return {
    memoizedModules: [...project.memoizedModules],
    bindingCandidateHooks: [...project.bindingCandidateHooks],
    externalCallbackModules: [...project.externalCallbackModules],
    bindingApiAlternatives: [...project.bindingApiAlternatives],

    bindingCompatibleComponentProps: [
      ...project.bindingCompatibleComponentProps,
    ].map(([key, value]) => [key, [...value].sort()]),

    staticIterationTables: [...project.staticIterationTables].map(
      ([key, value]) => [key, [...value].sort()],
    ),

    loadTimeModuleFields: [...project.loadTimeModuleFields].map(
      ([key, value]) => [key, [...value].sort()],
    ),

    conditionalHookModes: [...project.conditionalHookModes],
    reactHookModules: [...project.reactHookModules],
    componentExports: [...project.componentExports],
    snapshotHooks: [...project.snapshotHooks],

    sourceEffects: [...project.sourceEffects].map(([key, value]) => [
      key,
      serializeSourceEffect(value),
    ]),
  };
}

export function deserializeProjectModel(
  project: SerializedProjectModel,
): ProjectModel {
  return {
    memoizedModules: new Map(project.memoizedModules),
    bindingCandidateHooks: new Map(project.bindingCandidateHooks),
    externalCallbackModules: new Map(project.externalCallbackModules),
    bindingApiAlternatives: new Map(project.bindingApiAlternatives),

    bindingCompatibleComponentProps: new Map(
      project.bindingCompatibleComponentProps.map(([key, value]) => [
        key,
        new Set(value),
      ]),
    ),

    staticIterationTables: new Map(
      project.staticIterationTables.map(([key, value]) => [
        key,
        new Set(value),
      ]),
    ),

    loadTimeModuleFields: new Map(
      (project.loadTimeModuleFields ?? []).map(([key, value]) => [
        key,
        new Set(value),
      ]),
    ),

    conditionalHookModes: new Map(project.conditionalHookModes),
    reactHookModules: new Map(project.reactHookModules ?? []),
    componentExports: new Map(project.componentExports ?? []),
    snapshotHooks: new Map(project.snapshotHooks ?? []),

    sourceEffects: new Map(
      project.sourceEffects.map(([key, value]) => [
        key,
        deserializeSourceEffect(value),
      ]),
    ),
  };
}

export function cachedEffectModules(
  session: ProjectCacheSession,
): Record<string, CachedSourceEffectModule> {
  return session.previous?.effectModules ?? {};
}

export function previousProjectModel(
  session: ProjectCacheSession,
): ProjectModel | null {
  if (!session.previous?.projectModel) return null;

  try {
    return deserializeProjectModel(session.previous.projectModel);
  } catch {
    return null;
  }
}

export function projectModelFeatureKey(project: ProjectModel): string {
  const serialized = serializeProjectModel(project);

  return stableCacheKey({
    memoizedModules: serialized.memoizedModules,
    bindingCandidateHooks: serialized.bindingCandidateHooks,
    externalCallbackModules: serialized.externalCallbackModules,
    bindingApiAlternatives: serialized.bindingApiAlternatives,
    bindingCompatibleComponentProps: serialized.bindingCompatibleComponentProps,
    staticIterationTables: serialized.staticIterationTables,
    loadTimeModuleFields: serialized.loadTimeModuleFields,
    conditionalHookModes: serialized.conditionalHookModes,
    reactHookModules: serialized.reactHookModules,
    componentExports: serialized.componentExports,
    snapshotHooks: serialized.snapshotHooks,
  });
}

export function cachedProjectModel(
  session: ProjectCacheSession,
): ProjectModel | null {
  if (!session.exact || !session.previous?.projectModel) return null;

  try {
    return deserializeProjectModel(session.previous.projectModel);
  } catch {
    return null;
  }
}

export function previousCachedReport(
  session: ProjectCacheSession,
  key: string,
): CachedReportData | null {
  const report = session.previous?.reports?.[key];

  if (!report) return null;

  return {
    scannedFiles: report.scannedFiles,
    candidateFiles: report.candidateFiles,
    diagnostics: report.diagnostics,
    unverifiedFiles: report.unverifiedFiles,
  };
}

export function cachedReport(
  session: ProjectCacheSession,
  key: string,
): CachedReportData | null {
  if (!session.exact) return null;

  const report = session.previous?.reports?.[key];

  if (!report) return null;

  return {
    scannedFiles: report.scannedFiles,
    candidateFiles: report.candidateFiles,
    diagnostics: report.diagnostics,
    unverifiedFiles: report.unverifiedFiles,
  };
}

export function cacheHasSameFileSet(session: ProjectCacheSession): boolean {
  if (!session.previous) return false;

  const previousFiles = Object.keys(session.previous.files).sort();
  const currentFiles = Object.keys(session.files).sort();

  return (
    previousFiles.length === currentFiles.length &&
    previousFiles.every((file, index) => file === currentFiles[index])
  );
}

export function changedProjectFiles(session: ProjectCacheSession): string[] {
  if (!session.previous) return Object.keys(session.files);

  const all = new Set([
    ...Object.keys(session.previous.files),
    ...Object.keys(session.files),
  ]);

  return [...all]
    .filter(
      (file) =>
        session.previous?.files[file]?.hash !== session.files[file]?.hash,
    )
    .sort();
}

export function transitiveAffectedFiles(
  changedFiles: string[],
  previousModules: Readonly<Record<string, CachedSourceEffectModule>>,
  currentModules: Readonly<Record<string, CachedSourceEffectModule>>,
): Set<string> {
  const affected = new Set(changedFiles.map(normalizeRelative));
  const modules = new Map<string, { file: string; id: string }>();
  const reverse = new Map<string, Set<string>>();

  for (const source of [previousModules, currentModules]) {
    for (const [rawFile, module] of Object.entries(source)) {
      const file = normalizeRelative(rawFile);
      modules.set(file, { file, id: module.id });

      for (const dependency of module.importedModuleIds) {
        const importers = reverse.get(dependency) ?? new Set<string>();
        importers.add(file);
        reverse.set(dependency, importers);
      }
    }
  }

  const queue = [...affected].map(
    (file) => modules.get(file)?.id ?? file.toLowerCase(),
  );

  const visitedIds = new Set(queue);

  while (queue.length > 0) {
    const moduleId = queue.shift()!;

    for (const importerFile of reverse.get(moduleId) ?? []) {
      if (!affected.has(importerFile)) affected.add(importerFile);

      const importerId = modules.get(importerFile)?.id;

      if (importerId && !visitedIds.has(importerId)) {
        visitedIds.add(importerId);
        queue.push(importerId);
      }
    }
  }

  return affected;
}

export function knownReactFile(
  session: ProjectCacheSession,
  relativePath: string,
): boolean | undefined {
  return session.files[normalizeRelative(relativePath)]?.isReactFile;
}

export function recordReactFile(
  session: ProjectCacheSession,
  relativePath: string,
  isReactFile: boolean,
): void {
  const state = session.files[normalizeRelative(relativePath)];

  if (state) state.isReactFile = isReactFile;
}

export function saveProjectCache(
  session: ProjectCacheSession,
  project: ProjectModel,
  effectModules: Record<string, CachedSourceEffectModule> = session.previous
    ?.effectModules ?? {},
  reportKey?: string,
  report?: CachedReportData,
): void {
  if (!session.enabled || !session.filename) return;

  const reports: Record<string, CachedReportEntry> = session.exact
    ? { ...(session.previous?.reports ?? {}) }
    : {};

  if (reportKey && report)
    reports[reportKey] = { ...report, lastUsedAt: Date.now() };

  const prunedReports = Object.fromEntries(
    Object.entries(reports)
      .sort(([, left], [, right]) => right.lastUsedAt - left.lastUsedAt)
      .slice(0, MAX_CACHED_REPORTS),
  );

  session.dependencyLookups = combineDependencyLookups(session.dependencyLookups, takeDependencyLookups());

  writePayload(session.filename, {
    analyzerHash: currentAnalyzerHash(session.namespace),
    root: path.resolve(session.root),
    fingerprint: session.fingerprint,
    luauAliases: session.luauAliases,
    dependencyLookups: session.dependencyLookups,
    files: session.files,
    projectModel: serializeProjectModel(project),
    effectModules,
    reports: prunedReports,
    lastUsedAt: Date.now(),
  });
}

export function projectCachePath(root: string, namespace = "cli"): string {
  return projectCacheFilename(root, namespace);
}
