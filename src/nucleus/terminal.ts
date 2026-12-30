import { spawnSync } from "node:child_process";
import os from "node:os";
import { formatScanProgressLines, type ProgressRenderer } from "../progress";
import { renderFindings, renderHeader, renderNotes, renderSummary, renderTextReport, renderTitle, scorePaint } from "../reporter";
import type { ScanProgress, ScanReport } from "../types";
import { drawNucleus } from "./art";
import { nucleusDimensions, REACTION_TICKS, type Frame, type Glyphs, type NucleusSize, type Mood } from "./shared";

const RESET = "\u001b[0m";
const REVERSE = "\u001b[7m";
const CYAN = "\u001b[36m";
const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";

const BEGIN_FRAME = "\u001b[?2026h";
const END_FRAME = "\u001b[?2026l";

const FRAME_MS = 40;
const TICK_MS = 80;

const MARGIN = 2;
const GAP = 3;
const TEXT_COLUMNS = 40;
const TEXT_ROWS = 6;
const SPARE_ROWS = 4;

interface TerminalOutput {
  columns?: number;
  rows?: number;
  getColorDepth?(): number;
  _refreshSize?(): void;
  write(value: string): unknown;
}

export interface Nucleus {
  output: TerminalOutput;
  size: NucleusSize;
  glyphs: Glyphs;
  trueColor: boolean;
}

function supportsSextants(env: NodeJS.ProcessEnv): boolean {
  if (env.TERM_PROGRAM === "vscode") {
    const [major, minor] = (env.TERM_PROGRAM_VERSION ?? "").split(".").map(Number);
    return major === 1 && minor >= 108;
  }

  if (env.TERM_PROGRAM) return ["WezTerm", "ghostty", "kitty"].includes(env.TERM_PROGRAM);
  return Boolean(env.WT_SESSION || env.VTE_VERSION || /kitty|ghostty|foot/.test(env.TERM ?? ""));
}

export function selectNucleus(output: TerminalOutput, env: NodeJS.ProcessEnv = process.env): Nucleus | null {
  const colorDepth = output.getColorDepth?.() ?? 1;
  if (colorDepth < 8 || env.TERM === "dumb" || env.TERM === "linux") return null;

  const size = (["big", "small"] as const).find((candidate) => {
    const { columns, rows } = nucleusDimensions(candidate);
    return (
      (output.columns ?? 0) >= MARGIN + columns + GAP + TEXT_COLUMNS && (output.rows ?? 0) >= rows + SPARE_ROWS
    );
  });

  if (!size) return null;
  return { output, size, glyphs: supportsSextants(env) ? "sextants" : "quadrants", trueColor: colorDepth >= 24 };
}

function colorCode(color: number, background: boolean, trueColor: boolean): string {
  const code = Bun.color(color, trueColor ? "ansi-16m" : "ansi-256") ?? "";
  return background ? code.replace("[38;", "[48;") : code;
}

function renderRow(row: Frame[number], trueColor: boolean): string {
  let line = "";
  let active = "";

  for (const cell of row) {
    const style = cell
      ? (cell.reversed ? REVERSE : "") +
        colorCode(cell.color, false, trueColor) +
        (cell.background === undefined ? "" : colorCode(cell.background, true, trueColor))
      : "";

    if (style !== active) {
      line += RESET + style;
      active = style;
    }

    line += cell?.char ?? " ";
  }

  return active ? line + RESET : line;
}

function renderBesideNucleus(nucleus: Nucleus, frame: Frame, text: string[]): string[] {
  const { columns, rows } = nucleusDimensions(nucleus.size);
  const top = Math.max(0, Math.min(Math.floor((rows - TEXT_ROWS) / 2), rows - text.length));

  return Array.from({ length: Math.max(rows, text.length) }, (_, index) => {
    const art = index < rows ? renderRow(frame[index], nucleus.trueColor) : " ".repeat(columns);
    return `${" ".repeat(MARGIN)}${art}${" ".repeat(GAP)}${text[index - top] ?? ""}`;
  });
}

interface LiveBlock {
  draw(lines: string[]): boolean;
  isStuck(): boolean;
  finish(): void;
  clear(): void;
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function createLiveBlock(output: TerminalOutput, beforeInterrupt: () => void): LiveBlock {
  let height = 0;
  let width = 0;
  let stuck = false;

  const interrupt = (signal: NodeJS.Signals): void => {
    beforeInterrupt();
    finish();
    process.exit(128 + os.constants.signals[signal]);
  };

  const finish = (): void => {
    if (height === 0) return;
    for (const signal of SIGNALS) process.off(signal, interrupt);
    output.write(SHOW_CURSOR);
    height = 0;
    stuck = false;
  };

  const isStuck = (): boolean => {
    // Bun on Windows only notices a new size by itself while it reads keys
    output._refreshSize?.();
    stuck ||= height > 0 && ((output.columns ?? 0) < width || (output.rows ?? 0) <= height);
    return stuck;
  };

  return {
    isStuck,
    draw(lines) {
      if (isStuck()) return false;

      if (height === 0) {
        for (const signal of SIGNALS) process.on(signal, interrupt);
        output.write(HIDE_CURSOR);
        width = output.columns ?? 0;
      }

      const up = height > 0 ? `\u001b[${height}A` : "";
      const body = lines.map((line) => `\u001b[K${line}\r\n`).join("");
      output.write(`${BEGIN_FRAME}${up}\r${body}\u001b[J${END_FRAME}`);
      height = lines.length;
      return true;
    },
    finish,
    clear() {
      if (height > 0) output.write(`\u001b[${height}A\r\u001b[J`);
      finish();
    },
  };
}

function moodLine(mood: string): string {
  return `setMood("${mood}")`;
}

function reactionFor(score: number): { mood: Mood; line: string; sparkles: boolean } {
  if (score >= 75) return { mood: "happy", line: moodLine("yippee!"), sparkles: score >= 100 };
  if (score >= 50) return { mood: "unsure", line: moodLine("hmm?"), sparkles: false };
  return { mood: "panicked", line: moodLine("AAAAA"), sparkles: false };
}

export interface NucleusHeader extends ProgressRenderer {
  report(report: ScanReport, verbose: boolean): Promise<void>;
}

export function createNucleusHeader(nucleus: Nucleus): NucleusHeader {
  const { output, size, glyphs } = nucleus;
  const nucleusSpace = MARGIN + nucleusDimensions(size).columns + GAP;
  const scanTextWidth = (output.columns ?? 0) - nucleusSpace;
  const block = createLiveBlock(output, () => drawScan(true));

  let latest: ScanProgress | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let startedAt = 0;
  let drawnAt = -Infinity;

  const scannedFor = (): number => (performance.now() - startedAt) / TICK_MS;

  const drawScan = (resting = false): void => {
    if (!latest) return;
    drawnAt = performance.now();

    const text = [
      renderTitle(true),
      ...formatScanProgressLines(latest, scanTextWidth),
      "",
      `${CYAN}${moodLine("taking a peek")}${RESET}`,
    ];

    const frame = drawNucleus({ mood: "scanning", time: scannedFor(), resting }, size, glyphs);
    block.draw(renderBesideNucleus(nucleus, frame, text));
  };

  const drawScanWhenDue = (): void => {
    if (performance.now() - drawnAt >= FRAME_MS * 0.75) drawScan();
  };

  const stopScan = (): void => {
    clearInterval(timer);
    timer = undefined;
    latest = null;
  };

  return {
    update(progress) {
      latest = progress;
      if (!timer) {
        startedAt = performance.now();
        timer = setInterval(drawScanWhenDue, FRAME_MS);
      }
      drawScanWhenDue();
    },

    clear() {
      stopScan();
      block.clear();
    },

    async report(report, verbose) {
      const scanned = timer ? scannedFor() : 0;
      stopScan();

      const isStuck = block.isStuck();
      const columns = output.columns ?? 0;
      const rows = output.rows ?? 0;
      const textWidth = columns - nucleusSpace;
      const { mood, line, sparkles } = reactionFor(report.score);
      const notes = renderNotes(report, true, columns);
      const findings = [...renderFindings(report, true, verbose, columns), ...(notes.length > 0 ? ["", ...notes] : [])];
      const summary = [...renderSummary(report, true, true, textWidth), ""];

      const summaryRows = Math.max(nucleusDimensions(size).rows, summary.length + 1);
      const summaryFits =
        summaryRows < rows && summary.every((summaryLine) => Bun.stringWidth(summaryLine) <= textWidth);

      const isFinal = !report.partial && report.scannedFiles > 0;

      const printPlain = (): void => {
        block.clear();
        output.write(`${renderTextReport(report, true, true, verbose, output.columns)}\n`);
      };

      if (isStuck || !summaryFits || !isFinal) return printPlain();

      const headerText = [...renderHeader(report, true, textWidth), ...summary];

      const headerRows = Math.max(nucleusDimensions(size).rows, headerText.length + 1);
      const fits =
        headerRows + 1 + findings.length < rows &&
        findings.every((finding) => Bun.stringWidth(finding) <= columns);

      if (!fits) {
        block.clear();
        output.write(`${[...renderHeader(report, true), "", ...findings, ""].join("\n")}\n`);
      }

      const drawReaction = (time: number): boolean => {
        const typed = scorePaint(report.score, line.slice(0, Math.floor(time) * 2));
        const frame = drawNucleus({ mood, time, scannedFor: scanned, sparkles }, size, glyphs);
        const header = renderBesideNucleus(nucleus, frame, [...(fits ? headerText : summary), typed]);
        return block.draw(fits ? [...header, "", ...findings] : header);
      };

      if (!drawReaction(0)) return printPlain();
      const interrupted = await playReaction(drawReaction);

      block.finish();
      if (interrupted) process.exit(130);
    },
  };
}

// Reading keys from the background would suspend the whole process until someone brings it back
function isInForeground(): boolean {
  if (process.platform === "win32") return true;
  const { status, stdout } = spawnSync("ps", ["-o", "stat=", "-p", String(process.pid)], { encoding: "utf8" });
  return status === 0 && stdout.includes("+");
}

function listenForKeys(callback: (interrupted: boolean) => void): (() => void) | null {
  const input = process.stdin;
  if (!input.isTTY || !isInForeground()) return null;

  try {
    input.setRawMode(true);
  } catch {
    return null;
  }

  const listener = (data: Buffer): void => callback(data.includes(3));
  input.on("data", listener);
  input.resume();

  return () => {
    input.off("data", listener);
    input.setRawMode(false);
    input.pause();
  };
}

async function playReaction(draw: (time: number) => boolean): Promise<boolean> {
  let interrupted = false;
  let stop = (): void => {};

  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });

  const stopListening = listenForKeys((isInterrupt) => {
    interrupted = isInterrupt;
    stop();
  });

  if (stopListening) {
    const startedAt = performance.now();

    const timer = setInterval(() => {
      const time = (performance.now() - startedAt) / TICK_MS;
      if (time >= REACTION_TICKS || !draw(time)) stop();
    }, FRAME_MS);

    await stopped;
    clearInterval(timer);
    stopListening();
  }

  draw(REACTION_TICKS);
  return interrupted;
}
