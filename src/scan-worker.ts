import { parentPort } from "node:worker_threads";
import { analyzeReactFile } from "./file-analysis";
import {
  analyzeEffectModuleForWorker,
  indexEffectModuleForWorker,
  type EffectWorkerState,
} from "./project-effects";
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from "./parallel";
import type { SyntaxTree } from "./syntax";
import { takeDependencyLookups } from "./dependency-modules";
import { takeTimings } from "./timings";

if (!parentPort) throw new Error("Analysis worker requires a parent port");

const effectStates = new Map<string, EffectWorkerState>();
const treeCache = new Map<string, { source: string; tree: SyntaxTree }>();

parentPort.on("message", async (request: AnalysisWorkerRequest) => {
  try {
    if (request.type === "close") {
      for (const cached of treeCache.values()) cached.tree.delete?.();
      treeCache.clear();
      effectStates.clear();
      parentPort!.close();
      return;
    }

    if (request.type === "effect-index") {
      const modules = [];
      for (const file of request.files) {
        try {
          const result = await indexEffectModuleForWorker(file, request.moduleAliases);
          effectStates.set(file.id, result.state);
          treeCache.set(file.relativePath, { source: file.source, tree: result.tree });
          modules.push(result.indexed);
        } catch {
          // The normal scanner owns parse diagnostics, so failed effect modules
          // are omitted here exactly as they are in the sequential effect pass
        } finally {
          if (request.reportProgress) {
            parentPort!.postMessage({ type: "effect-index-progress", file: file.relativePath } satisfies AnalysisWorkerResponse);
          }
        }
      }
      parentPort!.postMessage({ type: "effect-index", modules, timings: takeTimings(), dependencyLookups: takeDependencyLookups() } satisfies AnalysisWorkerResponse);
      return;
    }

    if (request.type === "effect-analyze") {
      const modules = [...effectStates.values()].map((state) =>
        analyzeEffectModuleForWorker(state, request.moduleSummaries, request.exportedFunctions)
      );
      parentPort!.postMessage({ type: "effect-analyze", modules, timings: takeTimings(), dependencyLookups: takeDependencyLookups() } satisfies AnalysisWorkerResponse);
      return;
    }

    if (request.type === "react-scan") {
      const results = [];
      for (const file of request.files) {
        const cached = treeCache.get(file.relativePath);
        results.push(await analyzeReactFile(file, cached?.source === file.source ? cached.tree : undefined));
        if (request.reportProgress) {
          parentPort!.postMessage({ type: "react-scan-progress", file: file.relativePath } satisfies AnalysisWorkerResponse);
        }
      }
      parentPort!.postMessage({ type: "react-scan", results, timings: takeTimings(), dependencyLookups: takeDependencyLookups() } satisfies AnalysisWorkerResponse);
      return;
    }

    throw new Error(`Unknown analysis worker request: ${(request as { type?: string }).type ?? "unknown"}`);
  } catch (error) {
    const value = error instanceof Error ? error : new Error(String(error));
    parentPort!.postMessage({ type: "error", message: value.message, stack: value.stack } satisfies AnalysisWorkerResponse);
  }
});
