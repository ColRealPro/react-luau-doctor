import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { ReactFileAnalysisInput, ReactFileAnalysisResult } from "./file-analysis";
import type {
  AnalyzedEffectWorkerModule,
  EffectWorkerIndexInput,
  IndexedEffectWorkerModule,
} from "./project-effects";
import { mergeDependencyLookups, type DependencyLookup } from "./dependency-modules";
import { mergeTimings, type Timings } from "./timings";
import type { SourceEffectModuleSummary } from "./types";

export const MIN_PARALLEL_FILES = 16;
const MAX_ANALYSIS_WORKERS = 8;

export interface ReactScanWorkerRequest {
  type: "react-scan";
  files: ReactFileAnalysisInput[];
  reportProgress?: boolean;
}

export interface ReactScanWorkerResponse {
  type: "react-scan";
  results: ReactFileAnalysisResult[];
  timings: Timings;
  dependencyLookups: DependencyLookup[];
}

export interface EffectIndexWorkerRequest {
  type: "effect-index";
  files: EffectWorkerIndexInput[];
  moduleAliases: Map<string, string>;
  reportProgress?: boolean;
}

export interface EffectIndexWorkerResponse {
  type: "effect-index";
  modules: IndexedEffectWorkerModule[];
  timings: Timings;
  dependencyLookups: DependencyLookup[];
}

export interface EffectAnalyzeWorkerRequest {
  type: "effect-analyze";
  moduleSummaries: Map<string, SourceEffectModuleSummary>;
  exportedFunctions: Map<string, string>;
}

export interface EffectAnalyzeWorkerResponse {
  type: "effect-analyze";
  modules: AnalyzedEffectWorkerModule[];
  timings: Timings;
  dependencyLookups: DependencyLookup[];
}

export interface ReactScanWorkerProgress {
  type: "react-scan-progress";
  file: string;
}

export interface EffectIndexWorkerProgress {
  type: "effect-index-progress";
  file: string;
}

interface WorkerErrorResponse {
  type: "error";
  message: string;
  stack?: string;
}

export interface AnalysisWorkerCloseRequest {
  type: "close";
}

export type AnalysisWorkerRequest = ReactScanWorkerRequest | EffectIndexWorkerRequest | EffectAnalyzeWorkerRequest | AnalysisWorkerCloseRequest;
export type AnalysisWorkerResponse =
  | ReactScanWorkerResponse
  | ReactScanWorkerProgress
  | EffectIndexWorkerProgress
  | EffectIndexWorkerResponse
  | EffectAnalyzeWorkerResponse
  | WorkerErrorResponse;

function workerUrl(): URL {
  const filename = import.meta.url.endsWith(".ts") ? "scan-worker.ts" : "scan-worker.js";
  return new URL(`./${filename}`, import.meta.url);
}

export function analysisWorkerCount(fileCount: number): number {
  if (fileCount < MIN_PARALLEL_FILES) return 1;
  return Math.max(1, Math.min(MAX_ANALYSIS_WORKERS, availableParallelism(), Math.ceil(fileCount / 8)));
}

function balancedIndexes(files: Array<{ source: string }>, workerCount: number): number[] {
  const sizes = new Array<number>(workerCount).fill(0);
  const indexes = new Array<number>(files.length);
  const ordered = files.map((file, index) => ({ file, index })).sort((left, right) => right.file.source.length - left.file.source.length);

  for (const { file, index } of ordered) {
    let target = 0;
    for (let workerIndex = 1; workerIndex < workerCount; workerIndex += 1) {
      if (sizes[workerIndex] < sizes[target]) target = workerIndex;
    }
    indexes[index] = target;
    sizes[target] += file.source.length;
  }

  return indexes;
}

export class AnalysisWorkerPool {
  private readonly workers: Worker[];
  private readonly effectOwners = new Map<string, number>();
  private readonly activeWorkers = new Set<Worker>();

  constructor(workerCount: number) {
    this.workers = Array.from({ length: workerCount }, () => new Worker(workerUrl()));
  }

  async indexEffectModules(
    files: EffectWorkerIndexInput[],
    moduleAliases: Map<string, string>,
    onBatchComplete?: (count: number, file?: string) => void,
  ): Promise<IndexedEffectWorkerModule[]> {
    if (files.length === 0) return [];
    const assignments = balancedIndexes(files, this.workers.length);
    const batches = Array.from({ length: this.workers.length }, () => [] as EffectWorkerIndexInput[]);
    for (let index = 0; index < files.length; index += 1) {
      const owner = assignments[index];
      const file = files[index];
      batches[owner].push(file);
      this.effectOwners.set(file.relativePath, owner);
    }

    const results = await Promise.all(batches.map(async (batch, index) => {
      if (batch.length === 0) return [];
      const response = await this.send(
        this.workers[index],
        { type: "effect-index", files: batch, moduleAliases, reportProgress: Boolean(onBatchComplete) },
        (progress) => onBatchComplete?.(1, progress.file),
      );
      if (response.type !== "effect-index") throw new Error(`Unexpected analysis worker response: ${response.type}`);
      return response.modules;
    }));
    return results.flat();
  }

  async analyzeEffectModules(
    moduleSummaries: Map<string, SourceEffectModuleSummary>,
    exportedFunctions: Map<string, string>,
    onBatchComplete?: (count: number) => void,
  ): Promise<AnalyzedEffectWorkerModule[]> {
    const results = await Promise.all(this.workers.map(async (worker) => {
      const response = await this.send(worker, { type: "effect-analyze", moduleSummaries, exportedFunctions });
      if (response.type !== "effect-analyze") throw new Error(`Unexpected analysis worker response: ${response.type}`);
      onBatchComplete?.(response.modules.length);
      return response.modules;
    }));
    return results.flat();
  }

  async scanReactFiles(
    files: ReactFileAnalysisInput[],
    onBatchComplete?: (count: number, file?: string) => void,
  ): Promise<ReactFileAnalysisResult[]> {
    if (files.length === 0) return [];
    const batches = Array.from({ length: this.workers.length }, () => [] as ReactFileAnalysisInput[]);
    const sizes = new Array<number>(this.workers.length).fill(0);
    const unassigned: ReactFileAnalysisInput[] = [];

    for (const file of files) {
      const owner = this.effectOwners.get(file.relativePath);
      if (owner === undefined) {
        unassigned.push(file);
        continue;
      }
      batches[owner].push(file);
      sizes[owner] += file.source.length;
    }

    for (const file of [...unassigned].sort((left, right) => right.source.length - left.source.length)) {
      let target = 0;
      for (let index = 1; index < this.workers.length; index += 1) {
        if (sizes[index] < sizes[target]) target = index;
      }
      batches[target].push(file);
      sizes[target] += file.source.length;
    }

    const results = await Promise.all(batches.map(async (batch, index) => {
      if (batch.length === 0) return [];
      const response = await this.send(
        this.workers[index],
        { type: "react-scan", files: batch, reportProgress: Boolean(onBatchComplete) },
        (progress) => onBatchComplete?.(1, progress.file),
      );
      if (response.type !== "react-scan") throw new Error(`Unexpected analysis worker response: ${response.type}`);
      return response.results;
    }));
    return results.flat();
  }

  close(): void {
    for (const worker of this.workers) {
      worker.unref();
      if (this.activeWorkers.has(worker)) {
        void worker.terminate().catch(() => {});
        continue;
      }

      // Release cached syntax trees before runtime teardown to keep shutdown fast
      const timeout = setTimeout(() => void worker.terminate().catch(() => {}), 1000);
      timeout.unref();
      worker.once("exit", () => clearTimeout(timeout));
      try {
        worker.postMessage({ type: "close" } satisfies AnalysisWorkerCloseRequest);
      } catch {
        clearTimeout(timeout);
        void worker.terminate().catch(() => {});
      }
    }
  }

  private send(
    worker: Worker,
    request: AnalysisWorkerRequest,
    onProgress?: (progress: ReactScanWorkerProgress | EffectIndexWorkerProgress) => void,
  ): Promise<AnalysisWorkerResponse> {
    return new Promise((resolve, reject) => {
      this.activeWorkers.add(worker);
      const cleanup = (): void => {
        this.activeWorkers.delete(worker);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      const onMessage = (response: AnalysisWorkerResponse): void => {
        if (response.type === "react-scan-progress" || response.type === "effect-index-progress") {
          onProgress?.(response);
          return;
        }
        cleanup();
        if (response.type === "error") {
          const error = new Error(response.message);
          if (response.stack) error.stack = response.stack;
          reject(error);
          return;
        }
        mergeTimings(response.timings);
        mergeDependencyLookups(response.dependencyLookups);
        resolve(response);
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number): void => {
        cleanup();
        reject(new Error(`Analysis worker exited with code ${code}`));
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      try {
        worker.postMessage(request);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
}
