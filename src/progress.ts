import type { ScanProgress } from "./types";

const ANSI = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  magenta: "\u001b[35m",
  green: "\u001b[32m",
};

function paint(value: string, code: string): string {
  return `${code}${value}${ANSI.reset}`;
}

function takeColumns(characters: string[], width: number): string[] {
  let used = 0;
  const end = characters.findIndex((character) => (used += Bun.stringWidth(character)) > width);
  return end < 0 ? characters : characters.slice(0, end);
}

function truncateMiddle(value: string, width: number): string {
  if (width <= 0) return "";
  if (Bun.stringWidth(value) <= width) return value;
  const characters = [...value];
  if (width <= 3) return takeColumns(characters, width).join("");
  const left = takeColumns(characters, Math.ceil((width - 1) / 2));
  const right = takeColumns(characters.reverse(), Math.floor((width - 1) / 2)).reverse();
  return `${left.join("")}…${right.join("")}`;
}

function measure(progress: ScanProgress): { ratio: number; done: boolean; counter: string } {
  const total = Math.max(0, progress.total);
  const current = Math.max(0, Math.min(progress.current, total || progress.current));
  const ratio = total === 0 ? 1 : current / total;
  return {
    ratio,
    done: current >= total,
    counter: `${Math.round(ratio * 100).toString().padStart(3)}% ${current}/${total}`,
  };
}

function progressLabel(progress: ScanProgress): string {
  return progress.label ?? `Scanning${progress.phase ? ` ${progress.phase}` : ""}`;
}

function progressBar(progress: ScanProgress, width: number, colorized: boolean): string {
  const { ratio, done } = measure(progress);
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  const active = "█".repeat(filled);
  const remaining = "░".repeat(width - filled);
  if (!colorized) return `[${active}${remaining}]`;
  const coloredActive = active ? paint(active, !progress.partial && done ? ANSI.green : ANSI.magenta) : "";
  const coloredRemaining = remaining ? paint(remaining, ANSI.dim) : "";
  return `[${coloredActive}${coloredRemaining}]`;
}

export function formatScanProgressLines(progress: ScanProgress, width: number): string[] {
  const { counter } = measure(progress);
  const barWidth = Math.max(8, Math.min(24, width - counter.length - 3));
  return [
    truncateMiddle(progressLabel(progress), width),
    `${progressBar(progress, barWidth, true)} ${counter}`,
    progress.file ? paint(truncateMiddle(progress.file, width), ANSI.dim) : "",
  ];
}

export function formatScanProgress(progress: ScanProgress, terminalWidth = 120, colorized = false): string {
  const { counter: suffix } = measure(progress);
  const prefix = `${progressLabel(progress)} `;
  const fileBudget = Math.max(0, terminalWidth - prefix.length - suffix.length - 38);
  const file = progress.file && fileBudget >= 8 ? ` ${truncateMiddle(progress.file, fileBudget)}` : "";
  const barWidth = Math.max(12, Math.min(28, terminalWidth - prefix.length - suffix.length - Bun.stringWidth(file) - 8));
  const bar = progressBar(progress, barWidth, colorized);
  const line = `${prefix}${bar} ${suffix}${file}`;
  return Bun.stringWidth(line) <= terminalWidth ? line : `${prefix}${bar} ${suffix}`;
}

interface ProgressStream {
  isTTY?: boolean;
  columns?: number;
  write(value: string): unknown;
}

export interface ProgressRenderer {
  update(progress: ScanProgress): void;
  clear(): void;
}

export function createProgressRenderer(options: {
  stream?: ProgressStream;
  enabled?: boolean;
  colorized?: boolean;
  throttleMs?: number;
} = {}): ProgressRenderer {
  const stream = options.stream ?? process.stdout;
  const enabled = options.enabled ?? Boolean(stream.isTTY && !process.env.CI);
  const colorized = options.colorized ?? false;
  const throttleMs = options.throttleMs ?? 40;
  let lastWriteAt = 0;
  let lastProgress: ScanProgress | null = null;
  let visible = false;

  function render(progress: ScanProgress, force = false): void {
    if (!enabled) return;
    lastProgress = progress;
    const now = performance.now();
    if (!force && progress.current < progress.total && now - lastWriteAt < throttleMs) return;
    lastWriteAt = now;
    const line = formatScanProgress(progress, stream.columns || 120, colorized);
    stream.write(`\r\u001b[2K${line}`);
    visible = true;
  }

  return {
    update(progress) {
      const phaseChanged = lastProgress?.phase !== progress.phase || lastProgress?.label !== progress.label;
      render(progress, phaseChanged || progress.current >= progress.total || Boolean(progress.partial));
    },
    clear() {
      if (!enabled || !visible) return;
      stream.write("\r\u001b[2K");
      visible = false;
    },
  };
}
