import { parentPort, Worker, workerData } from "node:worker_threads";
import { scanProjects, type ProjectScanRequest } from "./project-scan";
import { mergeTimings, takeTimings, type Timings } from "./timings";
import type { ScanProgress, ScanReport } from "./types";

type ScanThreadMessage =
  | { type: "progress"; progress: ScanProgress }
  | { type: "report"; report: ScanReport; timings: Timings }
  | { type: "error"; message: string };

export function scanProjectsInThread(
  request: ProjectScanRequest,
  onProgress: (progress: ScanProgress) => void,
): Promise<ScanReport> {
  // The cache is keyed by the running script, so the thread has to run the CLI itself
  const worker = new Worker(Bun.main, { workerData: request });

  return new Promise<ScanReport>((resolve, reject) => {
    worker.on("message", (message: ScanThreadMessage) => {
      if (message.type === "progress") return onProgress(message.progress);
      if (message.type === "error") return reject(new Error(message.message));
      mergeTimings(message.timings);
      resolve(message.report);
    });
    worker.on("error", reject);
    worker.on("exit", (code) => reject(new Error(`Scan thread exited with code ${code}`)));
  }).finally(() => worker.unref());
}

export async function runScanThread(): Promise<void> {
  const post = (message: ScanThreadMessage): void => parentPort!.postMessage(message);

  try {
    const report = await scanProjects(workerData as ProjectScanRequest, (progress) =>
      post({ type: "progress", progress }),
    );
    post({ type: "report", report, timings: takeTimings() });
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}
