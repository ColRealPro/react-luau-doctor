import path from "node:path";
import { aggregateReports, scanProjectWithScope, type ScopedScanOptions } from "./scope";
import type { ScanProgress, ScanReport } from "./types";

export interface ProjectScanRequest {
  displayRoot: string;
  projectTargets: Array<{ projectRoot: string; targetRoot: string }>;
  maxDurationSeconds?: number;
  options: Omit<ScopedScanOptions, "targetRoot" | "deadlineAt" | "onProgress" | "analysisSession" | "onDelta">;
}

export async function scanProjects(
  { displayRoot, projectTargets, maxDurationSeconds, options }: ProjectScanRequest,
  onProgress?: (progress: ScanProgress) => void,
): Promise<ScanReport> {
  const deadlineAt =
    maxDurationSeconds !== undefined ? performance.now() + maxDurationSeconds * 1000 : undefined;

  const reports: Array<{ projectRoot: string; report: ScanReport }> = [];

  for (const { projectRoot, targetRoot } of projectTargets) {
    const projectName =
      projectTargets.length > 1 ? path.relative(displayRoot, projectRoot) || "." : undefined;

    const projectProgress = onProgress
      ? (progress: ScanProgress) =>
          onProgress({
            ...progress,
            phase: [projectName, progress.phase].filter(Boolean).join(":") || undefined,
            label: projectName && progress.label ? `${projectName}: ${progress.label}` : progress.label,
          })
      : undefined;

    const report = await scanProjectWithScope(projectRoot, {
      ...options,
      targetRoot,
      deadlineAt,
      onProgress: projectProgress,
    });

    reports.push({ projectRoot, report });
  }

  return aggregateReports(displayRoot, reports);
}
