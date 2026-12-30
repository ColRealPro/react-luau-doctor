import fs from "node:fs";
import path from "node:path";

import {
  cacheHasSameFileSet,
  cachedEffectModules,
  cachedProjectModel,
  cachedReport,
  type DiskFile,
  changedProjectFiles,
  knownReactFile,
  previousCachedReport,
  previousProjectModel,
  projectModelFeatureKey,
  materializeProjectCandidates,
  prepareProjectCache,
  recordReactFile,
  saveProjectCache,
  stableCacheKey,
  transitiveAffectedFiles,
} from "./cache";

import { loadConfig, validateKnownRules } from "./config";
import { discoverLuauFiles } from "./files";

import {
  analyzeReactFile,
  type ReactFileAnalysisInput,
  type ReactFileAnalysisResult,
} from "./file-analysis";

import { letInterruptThrough } from "./interrupt";
import { AnalysisWorkerPool, analysisWorkerCount } from "./parallel";
import { addStageTiming, phaseTimer, timeStage } from "./timings";

import {
  buildProjectModel,
  type ProjectModelModuleCacheEntry,
} from "./project-model";

import {
  buildProjectSourceEffects,
  type CachedSourceEffectModule,
  type ProjectEffectParseCacheEntry,
} from "./project-effects";

import type {
  Diagnostic,
  DoctorConfig,
  ScanFileInput,
  ScanOptions,
  ScanReport,
  Severity,
} from "./types";

const REACT_SOURCE_MARKER = /\b(?:React(?:Roblox)?|Roact(?:Compat)?)\b/i;

export interface ScanAnalysisSession {
  projectModelModules: Map<string, ProjectModelModuleCacheEntry>;
  effectModules?: Record<string, CachedSourceEffectModule>;
  effectModuleIds?: string[];
  projectFiles?: Map<string, string[]>;
  diskFiles?: Map<string, DiskFile | null>;
}

export function createScanAnalysisSession(): ScanAnalysisSession {
  return { projectModelModules: new Map(), projectFiles: new Map(), diskFiles: new Map() };
}

type ScanRuntimeOptions = ScanOptions & {
  analysisSession?: ScanAnalysisSession;
};

export function scoreDiagnostics(
  diagnostics: Diagnostic[],
  scannedFiles: number,
): number {
  const countedRootCauses = new Set<string>();

  const weightedFindings = diagnostics.reduce((total, diagnostic) => {
    if (diagnostic.rootCause) {
      const key = `${diagnostic.rule}\0${diagnostic.rootCause}`;

      if (countedRootCauses.has(key)) return total;

      countedRootCauses.add(key);
    }

    if (diagnostic.severity === "error") return total + 8;

    if (diagnostic.severity === "warning") return total + 3;

    return total + 1;
  }, 0);

  const penalty = (weightedFindings / Math.max(scannedFiles, 1)) * 20;

  return Math.max(0, Math.round(100 - Math.min(100, penalty)));
}

function countDiagnostics(diagnostics: Diagnostic[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    error: 0,
    warning: 0,
    suggestion: 0,
  };

  for (const diagnostic of diagnostics) counts[diagnostic.severity] += 1;

  return counts;
}

export function rebuildReport(
  report: ScanReport,
  diagnostics: Diagnostic[],
  metadata: Partial<
    Omit<ScanReport, "schemaVersion" | "diagnostics" | "counts" | "score">
  > = {},
): ScanReport {
  const sorted = [...diagnostics].sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.location.line - b.location.line ||
      b.severity.localeCompare(a.severity),
  );

  const next = { ...report, ...metadata };

  return {
    ...next,
    schemaVersion: 1,
    diagnostics: sorted,
    counts: countDiagnostics(sorted),
    score: scoreDiagnostics(sorted, next.scannedFiles),
  };
}

function normalizeRelative(value: string): string {
  return value.split(path.sep).join("/");
}

function candidateInputs(
  targetPath: string,
  projectRoot: string,
  config: DoctorConfig,
  options: ScanOptions,
): ScanFileInput[] {
  if (options.files) return options.files;

  const targetStat = fs.statSync(targetPath);

  return discoverLuauFiles(targetPath, config, projectRoot).map(
    (absolutePath) => ({
      absolutePath,
      forceScan: targetStat.isFile(),
    }),
  );
}

function projectInputs(
  root: string,
  config: DoctorConfig,
  scopedCandidates: ScanFileInput[],
  discovered?: Map<string, string[]>,
): ScanFileInput[] {
  let files = discovered?.get(root);

  if (!files) {
    files = discoverLuauFiles(root, config);
    discovered?.set(root, files);
  }

  const all = files.map(
    (absolutePath) => ({ absolutePath }) satisfies ScanFileInput,
  );

  const overlays = new Map<string, ScanFileInput>();

  for (const candidate of scopedCandidates) {
    const relativePath = normalizeRelative(
      candidate.relativePath ?? path.relative(root, candidate.absolutePath),
    );

    overlays.set(relativePath, candidate);
  }

  const result: ScanFileInput[] = [];
  const used = new Set<string>();

  for (const candidate of all) {
    const relativePath = normalizeRelative(
      path.relative(root, candidate.absolutePath),
    );

    result.push(overlays.get(relativePath) ?? candidate);
    used.add(relativePath);
  }

  for (const [relativePath, candidate] of overlays) {
    if (!used.has(relativePath)) result.push(candidate);
  }

  return result;
}

export async function scanPath(
  target = ".",
  options: ScanRuntimeOptions = {},
): Promise<ScanReport> {
  const startedAt = performance.now();
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const targetPath = path.resolve(cwd, target);

  if (!fs.existsSync(targetPath))
    throw new Error(`Scan path does not exist: ${target}`);

  const targetStat = fs.statSync(targetPath);

  const defaultRoot = targetStat.isFile()
    ? path.dirname(targetPath)
    : targetPath;

  const root = path.resolve(options.projectRoot ?? defaultRoot);
  const config: DoctorConfig = options.config ?? loadConfig(root);

  validateKnownRules(config);

  const candidates = timeStage("Find files", () => candidateInputs(targetPath, root, config, options));
  const targetIsProjectRoot = path.resolve(targetPath) === path.resolve(root);

  const modelCandidates =
    options.files || !targetIsProjectRoot
      ? timeStage("Find files", () => projectInputs(root, config, candidates, options.analysisSession?.projectFiles))
      : candidates;

  const hasSourceOverlays = modelCandidates.some(
    (candidate) => candidate.source !== undefined,
  );

  const canPersistCache = !hasSourceOverlays;

  const phaseSuffix = options.progressPhase
    ? ` (${options.progressPhase})`
    : "";

  const phaseId = (phase: string): string =>
    [options.progressPhase, phase].filter(Boolean).join(":");

  const progress = (
    phase: string,
    label: string,
    current: number,
    total: number,
    file?: string,
    partial?: boolean,
  ): void => {
    options.onProgress?.({
      current,
      total,
      file,
      partial,
      phase: phaseId(phase),
      label: `${label}${phaseSuffix}`,
    });
  };

  const cacheSession = await timeStage("Index project", () =>
    prepareProjectCache(
      root,
      modelCandidates,
      options.cache ?? true,
      (current, total, file) =>
        progress("index", "Indexing project", current, total, file),
      undefined,
      options.analysisSession?.diskFiles,
    ),
  );

  const deadlineAt =
    options.deadlineAt ??
    (options.maxDurationMs !== undefined
      ? startedAt + options.maxDurationMs
      : undefined);

  const respectInlineDisables =
    options.respectInlineDisables ?? config.respectInlineDisables ?? true;

  const minSeverity = options.minSeverity ?? "suggestion";

  const reportCacheKey = stableCacheKey({
    minSeverity,
    categories: options.categories ? [...options.categories].sort() : [],
    respectInlineDisables,
    rules: config.rules ?? {},
  });

  const canCacheWholeReport =
    canPersistCache &&
    targetIsProjectRoot &&
    options.files === undefined &&
    deadlineAt === undefined;

  const previousReport = canCacheWholeReport
    ? previousCachedReport(cacheSession, reportCacheKey)
    : null;

  const previousProject = previousProjectModel(cacheSession);

  const previousEffectModules =
    options.analysisSession?.effectModules ?? cachedEffectModules(cacheSession);

  let effectModuleIds = options.analysisSession?.effectModules
    ? options.analysisSession.effectModuleIds
    : undefined;

  const changedFiles = changedProjectFiles(cacheSession);

  if (canCacheWholeReport) {
    const reportHit = cachedReport(cacheSession, reportCacheKey);

    if (reportHit) {
      progress("report-cache", "Loading cached results", 1, 1);

      return {
        schemaVersion: 1,
        root,
        scannedFiles: reportHit.scannedFiles,
        candidateFiles: reportHit.candidateFiles,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        score: scoreDiagnostics(reportHit.diagnostics, reportHit.scannedFiles),
        counts: countDiagnostics(reportHit.diagnostics),
        diagnostics: reportHit.diagnostics,
        partial: false,
        skippedFiles: [],
        unverifiedFiles: reportHit.unverifiedFiles,
      };
    }
  }

  const projectParseCache = new Map<string, ProjectEffectParseCacheEntry>();

  const fileHashes = Object.fromEntries(
    Object.entries(cacheSession.files).map(([file, state]) => [
      file,
      state.hash,
    ]),
  );

  const materializedCandidates = timeStage("Read sources", () =>
    materializeProjectCandidates(cacheSession, modelCandidates),
  );

  const parallelEnabled =
    options.parallel !== false && deadlineAt === undefined;

  const workerCount = parallelEnabled
    ? analysisWorkerCount(
        Math.max(materializedCandidates.length, candidates.length),
      )
    : 1;

  const workerPool =
    workerCount > 1 ? new AnalysisWorkerPool(workerCount) : null;

  try {
    const cachedProject = cachedProjectModel(cacheSession);
    let effectsComplete = true;

    const effectPhases = phaseTimer("Build project effects");

    const reportEffectPhase: typeof progress = (phase, label, ...rest) => {
      effectPhases.mark(label);
      progress(phase, label, ...rest);
    };

    // Effects don't need the project model, so workers parse while the main
    // thread builds it
    const effectBuild = cachedProject?.sourceEffects.size
      ? null
      : timeStage("Build project effects", () =>
          buildProjectSourceEffects(
            root,
            materializedCandidates,
            projectParseCache,
            (effectProgress) => {
              if (effectProgress.phase === "parse") {
                reportEffectPhase(
                  "effects-parse",
                  "Parsing effect sources",
                  effectProgress.current,
                  effectProgress.total,
                  effectProgress.file,
                );
              } else if (effectProgress.phase === "index-functions") {
                reportEffectPhase(
                  "effects-index-functions",
                  "Indexing effect functions",
                  effectProgress.current,
                  effectProgress.total,
                );
              } else if (effectProgress.phase === "analyze-calls") {
                reportEffectPhase(
                  "effects-analyze-calls",
                  "Resolving effect calls",
                  effectProgress.current,
                  effectProgress.total,
                );
              } else if (effectProgress.phase === "assemble-graph") {
                reportEffectPhase(
                  "effects-assemble-graph",
                  "Building effect graph",
                  effectProgress.current,
                  effectProgress.total,
                );
              } else if (effectProgress.phase === "resolve") {
                reportEffectPhase(
                  "effects-resolve",
                  "Linking effect dependencies",
                  effectProgress.current,
                  effectProgress.total,
                );
              } else if (effectProgress.phase === "propagate") {
                reportEffectPhase(
                  "effects-propagate",
                  "Propagating project effects",
                  effectProgress.current,
                  effectProgress.total,
                );
              } else {
                reportEffectPhase(
                  "effects-summarize",
                  "Finalizing project effects",
                  effectProgress.current,
                  effectProgress.total,
                );
              }
            },
            fileHashes,
            previousEffectModules,
            workerPool ?? undefined,
            modelCandidates === candidates
              ? undefined
              : new Set(
                  candidates.map((candidate) =>
                    normalizeRelative(
                      candidate.relativePath ??
                        path.relative(root, candidate.absolutePath),
                    ),
                  ),
                ),
            effectModuleIds && new Set(effectModuleIds),
          ),
        );

    void effectBuild?.catch(() => undefined);

    let project = cachedProject;

    if (project && !options.analysisSession) {
      progress("project-cache", "Loading cached project analysis", 1, 1);
    } else {
      // Changed-scope scans share per-module project summaries between the current
      // and baseline passes. Even when the aggregate current model is cached, one
      // module-summary pass seeds the in-memory session so the baseline only has to
      // re-analyze files whose Git contents differ.
      progress("model", "Building project model", 0, 1);

      const rebuilt = timeStage("Build project model", () =>
        buildProjectModel(root, materializedCandidates, {
          fileHashes,
          moduleCache: options.analysisSession?.projectModelModules,
        }),
      );

      if (project?.sourceEffects) rebuilt.sourceEffects = project.sourceEffects;

      project = rebuilt;
      progress("model", "Building project model", 1, 1);
    }

    if (effectBuild) {
      const { effects, cacheModules, complete, moduleIds } = await effectBuild;
      effectPhases.end();

      project.sourceEffects = effects;
      cacheSession.effectModules = cacheModules;
      effectsComplete = complete;
      effectModuleIds = moduleIds;
    } else if (!cacheSession.effectModules) {
      cacheSession.effectModules = previousEffectModules;
    }

    if (options.analysisSession) {
      options.analysisSession.effectModules =
        cacheSession.effectModules ?? previousEffectModules;

      options.analysisSession.effectModuleIds = effectModuleIds;
    }

    const diagnostics: Diagnostic[] = [];
    const skippedFiles: string[] = [];
    const unverifiedFiles: string[] = [];
    let scannedFiles = 0;
    let scanCandidates = candidates;
    let incrementalReuse = false;

    const currentEffectModules =
      cacheSession.effectModules ?? previousEffectModules;

    if (
      canCacheWholeReport &&
      previousReport &&
      previousProject &&
      cacheHasSameFileSet(cacheSession) &&
      projectModelFeatureKey(previousProject) ===
        projectModelFeatureKey(project)
    ) {
      const affectedFiles = transitiveAffectedFiles(
        changedFiles,
        previousEffectModules,
        currentEffectModules,
      );

      diagnostics.push(
        ...previousReport.diagnostics.filter(
          (diagnostic) =>
            !affectedFiles.has(normalizeRelative(diagnostic.file)),
        ),
      );
      unverifiedFiles.push(
        ...(previousReport.unverifiedFiles ?? []).filter(
          (file) => !affectedFiles.has(normalizeRelative(file)),
        ),
      );

      scanCandidates = candidates.filter((candidate) => {
        const relativePath = normalizeRelative(
          candidate.relativePath ?? path.relative(root, candidate.absolutePath),
        );

        return affectedFiles.has(relativePath);
      });

      incrementalReuse = true;
    }

    let processedCandidates = 0;

    const scanLabel = incrementalReuse
      ? "Scanning affected React files"
      : "Scanning React files";

    const scanStartedAt = performance.now();
    progress("scan", scanLabel, 0, scanCandidates.length);

    const applyResult = (result: ReactFileAnalysisResult): void => {
      recordReactFile(cacheSession, result.relativePath, result.isReactFile);

      if (result.scanned) scannedFiles += 1;

      diagnostics.push(...result.diagnostics);
      if (result.unverified) unverifiedFiles.push(result.relativePath);
    };

    const prepareCandidate = (
      candidate: ScanFileInput,
    ): {
      input: ReactFileAnalysisInput;
      tree?: ProjectEffectParseCacheEntry["tree"];
    } | null => {
      const relativePath = normalizeRelative(
        candidate.relativePath ?? path.relative(root, candidate.absolutePath),
      );

      // Indexing already found every project file that exists
      if (
        candidate.source === undefined &&
        !cacheSession.files[relativePath] &&
        !fs.existsSync(candidate.absolutePath)
      )
        return null;

      const forceScan = candidate.forceScan ?? targetStat.isFile();
      const cached = projectParseCache.get(relativePath);

      if (
        !forceScan &&
        !cached &&
        !changedFiles.includes(relativePath) &&
        knownReactFile(cacheSession, relativePath) === false
      )
        return null;

      const source =
        candidate.source ??
        cached?.source ??
        cacheSession.sources.get(relativePath) ??
        fs.readFileSync(candidate.absolutePath, "utf8");

      if (!forceScan && !REACT_SOURCE_MARKER.test(source)) {
        recordReactFile(cacheSession, relativePath, false);

        return null;
      }

      return {
        input: {
          absolutePath: candidate.absolutePath,
          relativePath,
          source,
          forceScan,
          project,
          config,
          categories: options.categories,
          minSeverity,
          respectInlineDisables,
        },

        tree: cached && cached.source === source ? cached.tree : undefined,
      };
    };

    if (parallelEnabled) {
      const prepared = scanCandidates
        .map(prepareCandidate)
        .filter((value) => value !== null);

      if (workerPool && prepared.length >= 16) {
        let completed = scanCandidates.length - prepared.length;
        progress("scan", scanLabel, completed, scanCandidates.length);

        const results = await workerPool.scanReactFiles(
          prepared.map((entry) => entry.input),
          options.onProgress
            ? (count, file) => {
                completed += count;

                progress(
                  "scan",
                  scanLabel,
                  Math.min(completed, scanCandidates.length),
                  scanCandidates.length,
                  file,
                );
              }
            : undefined,
        );

        for (const result of results) applyResult(result);

        processedCandidates = scanCandidates.length;
        progress("scan", scanLabel, processedCandidates, scanCandidates.length);
      } else {
        for (const entry of prepared) {
          await letInterruptThrough();
          applyResult(await analyzeReactFile(entry.input, entry.tree));
          processedCandidates += 1;

          progress(
            "scan",
            scanLabel,
            processedCandidates,
            prepared.length,
            entry.input.relativePath,
          );
        }
      }
    } else {
      for (
        let candidateIndex = 0;
        candidateIndex < scanCandidates.length;
        candidateIndex += 1
      ) {
        await letInterruptThrough();

        const candidate = scanCandidates[candidateIndex];

        const relativePath = normalizeRelative(
          candidate.relativePath ?? path.relative(root, candidate.absolutePath),
        );

        if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
          for (const remaining of scanCandidates.slice(candidateIndex)) {
            skippedFiles.push(
              normalizeRelative(
                remaining.relativePath ??
                  path.relative(root, remaining.absolutePath),
              ),
            );
          }

          progress(
            "scan",
            scanLabel,
            processedCandidates,
            scanCandidates.length,
            relativePath,
            true,
          );

          break;
        }

        try {
          const prepared = prepareCandidate(candidate);

          if (!prepared) continue;

          applyResult(await analyzeReactFile(prepared.input, prepared.tree));
        } finally {
          processedCandidates = candidateIndex + 1;

          progress(
            "scan",
            scanLabel,
            processedCandidates,
            scanCandidates.length,
            relativePath,
          );
        }
      }
    }

    addStageTiming("Analyze React files", performance.now() - scanStartedAt);

    if (incrementalReuse) {
      scannedFiles = Object.values(cacheSession.files).filter(
        (state) => state.isReactFile === true,
      ).length;
    }

    diagnostics.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.location.line - b.location.line ||
        b.severity.localeCompare(a.severity),
    );

    const report: ScanReport = {
      schemaVersion: 1,
      root,
      scannedFiles,
      candidateFiles: candidates.length,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      score: scoreDiagnostics(diagnostics, scannedFiles),
      counts: countDiagnostics(diagnostics),
      diagnostics,
      partial: skippedFiles.length > 0,
      skippedFiles,
      unverifiedFiles: unverifiedFiles.length ? [...new Set(unverifiedFiles)].sort() : undefined,
    };

    if (canPersistCache)
      timeStage("Save cache", () =>
        saveProjectCache(
          cacheSession,
          // A later full scan must rebuild effects rather than trust a partial set
          effectsComplete ? project : { ...project, sourceEffects: new Map() },
          cacheSession.effectModules ?? cachedEffectModules(cacheSession),
          canCacheWholeReport && !report.partial ? reportCacheKey : undefined,
          canCacheWholeReport && !report.partial
            ? {
                scannedFiles: report.scannedFiles,
                candidateFiles: report.candidateFiles ?? candidates.length,
                diagnostics: report.diagnostics,
                unverifiedFiles: report.unverifiedFiles,
              }
            : undefined,
        ),
      );

    return report;
  } finally {
    workerPool?.close();
  }
}
