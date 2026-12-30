import { afterAll, beforeAll, expect, test } from "bun:test";
import { drawNucleus } from "../src/nucleus/art";
import { REACTION_TICKS } from "../src/nucleus/shared";
import { createNucleusHeader, selectNucleus } from "../src/nucleus/terminal";
import type { ScanReport } from "../src/types";

const stdinIsTTY = process.stdin.isTTY;
beforeAll(() => void (process.stdin.isTTY = false));
afterAll(() => void (process.stdin.isTTY = stdinIsTTY));

function terminal(columns: number, rows: number, colorDepth = 24) {
  const written: string[] = [];
  return {
    columns,
    rows,
    getColorDepth: () => colorDepth,
    write: (value: string) => written.push(value),
    written,
  };
}

test("picks the largest nucleus that fits the terminal", () => {
  expect(selectNucleus(terminal(80, 24), {})?.size).toBe("big");
  expect(selectNucleus(terminal(70, 24), {})?.size).toBe("small");
  expect(selectNucleus(terminal(80, 14), {})?.size).toBe("small");
  expect(selectNucleus(terminal(50, 24), {})).toBeNull();
  expect(selectNucleus(terminal(80, 24, 4), {})).toBeNull();
});

test("only uses sextants where the terminal draws them", () => {
  const glyphs = (env: NodeJS.ProcessEnv) => selectNucleus(terminal(80, 24), env)?.glyphs;
  expect(glyphs({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.108.0" })).toBe("sextants");
  expect(glyphs({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.107.1" })).toBe("quadrants");
  expect(glyphs({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "2.3.10" })).toBe("quadrants");
  expect(glyphs({})).toBe("quadrants");
});

test("scanning leaves nothing behind and gives the cursor back", () => {
  const output = terminal(80, 24);
  const progress = createNucleusHeader(selectNucleus(output, {})!);
  progress.update({ current: 1, total: 2, label: "Scanning files", file: "Menu.luau" });
  progress.clear();

  const text = output.written.join("");
  const drawnRows = text.split("\n").length - 1;
  expect(text).toContain("Menu.luau");
  expect(text).toEndWith(`\u001b[${drawnRows}A\r\u001b[J\u001b[?25h`);
});

const report: ScanReport = {
  schemaVersion: 1,
  root: "",
  scannedFiles: 1,
  durationMs: 1,
  score: 90,
  counts: { error: 0, warning: 1, suggestion: 0 },
  diagnostics: [
    {
      id: "1",
      rule: "example",
      category: "Hooks",
      severity: "warning",
      message: "Example finding",
      file: "Menu.luau",
      location: { line: 1, column: 1, endLine: 1, endColumn: 2 },
    },
  ],
};

test.each([
  ["fits the window", 40, {}, true],
  ["is taller than the window", 18, {}, true],
  ["comes after the window got narrower", 40, { columns: 60 }, false],
  ["comes after the window got shorter", 40, { rows: 10 }, false],
])("prints the findings and score when the report %s", async (_, rows, resized, reacts) => {
  const output = terminal(80, rows);
  const header = createNucleusHeader(selectNucleus(output, {})!);
  header.update({ current: 1, total: 1, label: "Scanning files" });
  Object.assign(output, resized);
  output.written.length = 0;
  await header.report(report, false);

  const text = output.written.join("");
  expect(text).toContain("Example finding");
  expect(text).toContain("Score: 90/100");
  expect(text.includes("setMood")).toBe(reacts);
  expect(text.indexOf("Score") < text.indexOf("Example finding")).toBe(reacts && rows === 40);
  expect(text).not.toMatch(/[^\r\n]\u001b\[K\r/);
});

test.each([1, 2, 3, 4])("keeps the report when the window narrows at size check %i", async (narrowsAt) => {
  let checks = 0;
  const output = Object.assign(terminal(80, 40), {
    _refreshSize: () => {
      checks += 1;
      if (checks === narrowsAt) output.columns = 60;
    },
  });
  const header = createNucleusHeader(selectNucleus(output, {})!);
  header.update({ current: 1, total: 1, label: "Scanning files" });
  await header.report(report, false);

  expect(output.written.join("")).toContain("Example finding");
  expect(output.written.join("")).toContain("Score: 90/100");
});

test("keeps the report when keys can't be read", async () => {
  const { setRawMode } = process.stdin;
  process.stdin.isTTY = true;
  process.stdin.setRawMode = () => {
    throw new Error("unavailable");
  };

  try {
    const output = terminal(80, 40);
    await createNucleusHeader(selectNucleus(output, {})!).report(report, false);
    expect(output.written.join("")).toContain("Example finding");
    expect(output.written.join("")).toContain('setMood("yippee!")');
  } finally {
    process.stdin.isTTY = false;
    process.stdin.setRawMode = setRawMode;
  }
});

test.each([{ partial: true }, { scannedFiles: 0 }])("doesn't react to an incomplete score", async (incomplete) => {
  const output = terminal(80, 40);
  await createNucleusHeader(selectNucleus(output, {})!).report({ ...report, ...incomplete }, false);
  expect(output.written.join("")).toContain("Score: 90/100");
  expect(output.written.join("")).not.toContain("setMood");
});

test("stops redrawing once the window is too short for it", async () => {
  const output = terminal(80, 24);
  const header = createNucleusHeader(selectNucleus(output, {})!);
  header.update({ current: 1, total: 2, label: "Scanning files" });
  output.rows = 10;
  output.written.length = 0;
  await Bun.sleep(100);
  expect(output.written).toEqual([]);
  header.clear();
});

test("reactions come to rest before they stop", () => {
  for (const mood of ["happy", "unsure", "panicked"] as const) {
    const cells = (time: number) =>
      drawNucleus({ mood, time }, "big", "sextants").flatMap((row) => row.map((cell) => cell?.char));
    const last = cells(REACTION_TICKS);
    const changedSince = (time: number) => cells(time).filter((char, index) => char !== last[index]).length;

    expect(changedSince(REACTION_TICKS - 0.5)).toBeLessThan(10);
    expect(changedSince(REACTION_TICKS / 2)).toBeGreaterThan(40);
  }
});

test.each(["big", "small"] as const)("light moves along the %s orbits without breaking the lines", (size) => {
  const frames = Array.from({ length: 60 }, (_, time) =>
    drawNucleus({ mood: "scanning", time, resting: true }, size, "sextants").flat().map((cell) => cell !== undefined),
  );

  const drawnIn = frames[0].map((_, index) => frames.filter((frame) => frame[index]).length);
  expect(drawnIn.filter((count) => count > 30 && count < 60)).toEqual([]);
});
