import packageJson from "../package.json";
import type { TimingEntry, Timings } from "./timings";
import type { Diagnostic, RuleDefinition, ScanReport, Severity } from "./types";

const VERSION = packageJson.version;

const SYMBOLS: Record<Severity, string> = {
  error: "x",
  warning: "!",
  suggestion: "i",
};

const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  yellow: "\u001b[33m",
  cyan: "\u001b[36m",
  green: "\u001b[32m",
  magenta: "\u001b[35m",
};

function paint(value: string, ...codes: string[]): string {
  return `${codes.join("")}${value}${ANSI.reset}`;
}

function severityPaint(severity: Severity, value: string): string {
  if (severity === "error") return paint(value, ANSI.bold, ANSI.red);
  if (severity === "warning") return paint(value, ANSI.bold, ANSI.yellow);
  return paint(value, ANSI.bold, ANSI.magenta);
}

export function scoreLabel(score: number): string {
  if (score >= 90) return "Excellent";
  if (score >= 75) return "Good";
  if (score >= 50) return "Needs work";
  return "Critical";
}

export function scorePaint(score: number, value: string): string {
  if (score >= 75) return paint(value, ANSI.bold, ANSI.green);
  if (score >= 50) return paint(value, ANSI.bold, ANSI.yellow);
  return paint(value, ANSI.bold, ANSI.red);
}

function terminalWidth(value: number): number {
  return Math.max(32, value || 120);
}

function wrapWords(value: string, width: number): string[] {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized) return [""];
  if (width <= 1) return [normalized];

  const lines: string[] = [];
  let line = "";
  for (const word of normalized.split(" ")) {
    if (!line) {
      line = word;
      continue;
    }
    if (line.length + 1 + word.length <= width) {
      line += ` ${word}`;
      continue;
    }
    lines.push(line);
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

function wrapFirstThen(value: string, firstWidth: number, continuationWidth: number): string[] {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized) return [""];

  const words = normalized.split(" ");
  const lines: string[] = [];
  let width = Math.max(1, firstWidth);
  let line = "";

  for (const word of words) {
    if (!line) {
      line = word;
      continue;
    }
    if (line.length + 1 + word.length <= width) {
      line += ` ${word}`;
      continue;
    }
    lines.push(line);
    line = word;
    width = Math.max(1, continuationWidth);
  }
  if (line) lines.push(line);
  return lines;
}

function renderDiagnosticLines(diagnostic: Diagnostic, colorized: boolean, width: number, baseIndent = "  "): string[] {
  const symbol = SYMBOLS[diagnostic.severity];
  const location = `${diagnostic.file}:${diagnostic.location.line}:${diagnostic.location.column}`;
  const prefixVisible = baseIndent.length + symbol.length + 1 + location.length + 2;
  const continuationIndent = "    ";
  const continuationWidth = Math.max(16, width - continuationIndent.length);
  const firstWidth = width - prefixVisible;
  const splitMessage = firstWidth < 24;
  const messageLines = splitMessage
    ? wrapWords(diagnostic.message, continuationWidth)
    : wrapFirstThen(diagnostic.message, firstWidth, continuationWidth);
  const rendered: string[] = [];

  const symbolText = colorized ? severityPaint(diagnostic.severity, symbol) : symbol;
  const locationText = colorized ? paint(location, ANSI.bold) : location;

  if (splitMessage) {
    rendered.push(`${baseIndent}${symbolText} ${locationText}`);
    for (const messageLine of messageLines) rendered.push(`${continuationIndent}${messageLine}`);
    return rendered;
  }

  rendered.push(`${baseIndent}${symbolText} ${locationText}  ${messageLines[0]}`);
  for (const messageLine of messageLines.slice(1)) rendered.push(`${continuationIndent}${messageLine}`);
  return rendered;
}

function renderIndentedWrapped(value: string, colorized: boolean, width: number, indent = "    "): string[] {
  const wrapped = wrapWords(value, Math.max(16, width - indent.length));
  return wrapped.map((line) => `${indent}${colorized ? paint(line, ANSI.dim) : line}`);
}

export function renderRulesList(
  ruleDefinitions: RuleDefinition[],
  width: number | undefined,
  severityOverrides: ReadonlyMap<string, string> = new Map(),
  colorized = false,
  projectRules: ReadonlySet<string> = new Set(),
): string {
  const title = colorized ? paint("React-Luau Doctor Rules", ANSI.bold, ANSI.magenta) : "React-Luau Doctor Rules";
  if (ruleDefinitions.length === 0) return `${title}\n0 rules`;

  const severityOf = (rule: RuleDefinition) => severityOverrides.get(rule.id) ?? rule.severity;
  const sourceOf = (rule: RuleDefinition) => (projectRules.has(rule.id) ? "(project)" : "(default)");
  const indent = "    ";
  const gap = "  ";
  const severityWidth = Math.max(...ruleDefinitions.map((rule) => severityOf(rule).length));
  const ruleWidth = Math.max(...ruleDefinitions.map((rule) => rule.id.length));
  const sourceWidth = Math.max(...ruleDefinitions.map((rule) => sourceOf(rule).length));
  const descriptionStart = indent.length + severityWidth + gap.length + ruleWidth + 1 + sourceWidth + gap.length;
  const dim = (value: string) => (colorized ? paint(value, ANSI.dim) : value);
  const lines: string[] = [title, dim(`${ruleDefinitions.length} rules`)];

  for (const [category, categoryRules] of Map.groupBy(ruleDefinitions, (rule) => rule.category)) {
    lines.push("", `${colorized ? paint(category, ANSI.bold) : category} ${dim(`(${categoryRules.length})`)}`);

    for (const rule of categoryRules) {
      const severity = severityOf(rule);
      const severityCell = severity.padEnd(severityWidth);
      const description = fitDescription(rule.description, width ? width - descriptionStart : undefined);
      const cells = [
        severity === "off" || !colorized ? dim(severityCell) : severityPaint(severity as Severity, severityCell),
        gap,
        colorized ? paint(rule.id.padEnd(ruleWidth), ANSI.bold) : rule.id.padEnd(ruleWidth),
        " ",
        dim(sourceOf(rule).padEnd(sourceWidth)),
        description ? `${gap}${dim(description)}` : "",
      ];
      lines.push(`${indent}${cells.join("")}`.trimEnd());
    }
  }

  return lines.join("\n");
}

function fitDescription(description: string, room: number | undefined): string {
  const text = description.trim().replace(/\s+/g, " ").replace(/\.$/, "");
  if (room === undefined || text.length <= room) return text;
  if (room < 16) return "";
  return `${text.slice(0, room - 1).trimEnd()}…`;
}

function renderCounts(report: ScanReport, colorized: boolean): string {
  if (!colorized) {
    return `${report.counts.error} errors, ${report.counts.warning} warnings, ${report.counts.suggestion} suggestions`;
  }
  return [
    severityPaint("error", `${report.counts.error} errors`),
    severityPaint("warning", `${report.counts.warning} warnings`),
    severityPaint("suggestion", `${report.counts.suggestion} suggestions`),
  ].join(", ");
}

function rootCauseSummary(report: ScanReport): string | null {
  const sites = new Map<string, number>();

  for (const diagnostic of report.diagnostics) {
    if (!diagnostic.rootCause) continue;
    const key = `${diagnostic.rule}\0${diagnostic.rootCause}`;
    sites.set(key, (sites.get(key) ?? 0) + 1);
  }

  const shared = [...sites.values()].filter((count) => count > 1);
  if (shared.length === 0) return null;

  const findings = shared.reduce((total, count) => total + count, 0);
  return `${findings} findings come from ${shared.length} root cause${shared.length === 1 ? "" : "s"}, each counted once in the score`;
}

export function renderTitle(colorized: boolean): string {
  return colorized
    ? `${paint("React-Luau Doctor", ANSI.bold, ANSI.magenta)} ${paint(`v${VERSION}`, ANSI.dim)}`
    : `React-Luau Doctor v${VERSION}`;
}

export function renderHeader(report: ScanReport, colorized: boolean, width = Infinity): string[] {
  const scopeSuffix = report.scope && report.scope !== "full" ? ` (${report.scope} scope)` : "";
  const scanned = `Scanned ${report.scannedFiles} React-Luau files in ${report.durationMs.toFixed(2)}ms${scopeSuffix}`;
  const lines = [renderTitle(colorized), ...wrapWords(scanned, width)];
  if (report.partial) {
    const message = `Partial scan: ${(report.skippedFiles ?? []).length} candidate files skipped after the time budget`;
    for (const line of wrapWords(message, width)) lines.push(colorized ? severityPaint("warning", line) : line);
  }
  return lines;
}

function renderVerboseDiagnostics(report: ScanReport, colorized: boolean, width: number): string[] {
  if (report.diagnostics.length === 0) {
    return [colorized ? paint("No issues found", ANSI.bold, ANSI.green) : "No issues found"];
  }

  const lines: string[] = [];
  let currentFile = "";
  for (const diagnostic of report.diagnostics) {
    if (diagnostic.file !== currentFile) {
      if (currentFile) lines.push("");
      currentFile = diagnostic.file;
      lines.push(colorized ? paint(currentFile, ANSI.bold, ANSI.cyan) : currentFile);
    }
    lines.push(...renderDiagnosticLines(diagnostic, colorized, width));
    const metadata = `${diagnostic.rule} [${diagnostic.category}]`;
    lines.push(...renderIndentedWrapped(metadata, colorized, width));
    if (diagnostic.help) lines.push(...renderIndentedWrapped(diagnostic.help, colorized, width));
  }
  return lines;
}

interface RuleGroup {
  rule: string;
  category: string;
  severity: Severity;
  diagnostics: Diagnostic[];
}

function groupedDiagnostics(report: ScanReport): RuleGroup[] {
  const groups = new Map<string, RuleGroup>();
  const rank: Record<Severity, number> = { error: 2, warning: 1, suggestion: 0 };
  for (const diagnostic of report.diagnostics) {
    const existing = groups.get(diagnostic.rule);
    if (existing) {
      existing.diagnostics.push(diagnostic);
      if (rank[diagnostic.severity] > rank[existing.severity]) existing.severity = diagnostic.severity;
    } else {
      groups.set(diagnostic.rule, {
        rule: diagnostic.rule,
        category: diagnostic.category,
        severity: diagnostic.severity,
        diagnostics: [diagnostic],
      });
    }
  }
  return [...groups.values()].sort(
    (a, b) => rank[b.severity] - rank[a.severity] || b.diagnostics.length - a.diagnostics.length || a.rule.localeCompare(b.rule),
  );
}

function collapseRootCauses(diagnostics: Diagnostic[]): { diagnostic: Diagnostic; sites: number }[] {
  const byRootCause = new Map<string, { diagnostic: Diagnostic; sites: number }>();
  const result: { diagnostic: Diagnostic; sites: number }[] = [];

  for (const diagnostic of diagnostics) {
    const existing = diagnostic.rootCause ? byRootCause.get(diagnostic.rootCause) : undefined;

    if (existing) {
      existing.sites += 1;
      continue;
    }

    const entry = { diagnostic, sites: 1 };
    result.push(entry);
    if (diagnostic.rootCause) byRootCause.set(diagnostic.rootCause, entry);
  }

  return result;
}

function renderCompactDiagnostics(report: ScanReport, colorized: boolean, width: number): string[] {
  if (report.diagnostics.length === 0) {
    return [colorized ? paint("No issues found", ANSI.bold, ANSI.green) : "No issues found"];
  }

  const groups = groupedDiagnostics(report);
  const shown = groups.slice(0, 3);
  const lines: string[] = ["Top rules:"];
  let shownFindings = 0;

  for (const group of shown) {
    shownFindings += group.diagnostics.length;
    const symbol = colorized ? severityPaint(group.severity, SYMBOLS[group.severity]) : SYMBOLS[group.severity];
    const countLabel = `${group.diagnostics.length} finding${group.diagnostics.length === 1 ? "" : "s"}`;
    const ruleLabel = colorized ? paint(group.rule, ANSI.bold) : group.rule;
    const metadata = colorized ? paint(`[${group.category}]`, ANSI.dim) : `[${group.category}]`;
    lines.push(`${symbol} ${ruleLabel} ${metadata}  ${countLabel}`);

    const representatives = collapseRootCauses(group.diagnostics);

    for (const { diagnostic, sites } of representatives.slice(0, 3)) {
      const location = `${diagnostic.file}:${diagnostic.location.line}:${diagnostic.location.column}`;
      const detail = `${location}  ${diagnostic.message}`;
      const wrapped = wrapWords(detail, Math.max(16, width - 4));
      for (const line of wrapped) lines.push(colorized ? `    ${paint(line, ANSI.dim)}` : `    ${line}`);
      if (sites > 1) {
        const note = `${sites} call sites reach the same code at ${diagnostic.rootCause}`;
        lines.push(colorized ? `      ${paint(note, ANSI.dim)}` : `      ${note}`);
      }
    }
    if (representatives.length > 3) {
      const hidden = representatives.slice(3).reduce((total, entry) => total + entry.sites, 0);
      lines.push(`    +${hidden} more`);
    }
  }

  const hiddenRules = groups.length - shown.length;
  const hiddenFindings = report.diagnostics.length - shownFindings;
  if (hiddenRules > 0 || hiddenFindings > 0) {
    lines.push("");
    lines.push(`+${hiddenRules} more rules and ${hiddenFindings} more findings. Run react-luau-doctor --verbose for every finding`);
  }
  return lines;
}

export function renderFindings(report: ScanReport, colorized: boolean, verbose: boolean, outputWidth: number): string[] {
  const width = terminalWidth(outputWidth);
  return verbose ? renderVerboseDiagnostics(report, colorized, width) : renderCompactDiagnostics(report, colorized, width);
}

export function renderSummary(report: ScanReport, showScore: boolean, colorized: boolean, width = Infinity): string[] {
  const lines = [renderCounts(report, colorized)];
  const rootCauses = rootCauseSummary(report);
  if (rootCauses)
    for (const line of wrapWords(rootCauses, width))
      lines.push(colorized ? paint(line, ANSI.dim) : line);
  if (showScore) {
    const score = `Score: ${report.score}/100 (${scoreLabel(report.score)})`;
    lines.push(colorized ? scorePaint(report.score, score) : score);
  }
  return lines;
}

export function renderNotes(report: ScanReport, colorized: boolean, outputWidth: number): string[] {
  return (report.notes ?? [])
    .flatMap((note) => wrapWords(`Note: ${note}`, terminalWidth(outputWidth)))
    .map((line) => (colorized ? paint(line, ANSI.dim) : line));
}

export function renderTextReport(
  report: ScanReport,
  showScore = true,
  colorized = false,
  verbose = true,
  outputWidth = 120,
): string {
  const lines = [
    ...renderHeader(report, colorized),
    "",
    ...renderFindings(report, colorized, verbose, outputWidth),
    "",
    ...renderSummary(report, showScore, colorized),
  ];
  const notes = renderNotes(report, colorized, outputWidth);
  if (notes.length > 0) lines.push("", ...notes);
  return lines.join("\n");
}

interface TimingRow {
  name: string;
  ms: number;
  count?: number;
  children: TimingRow[];
}

// Names group on their first `/`, so `Parse/Build tree` is listed under `Parse`
function timingRows(entries: Record<string, TimingEntry>, sorted: boolean): TimingRow[] {
  const rows: TimingRow[] = [];
  const groups = new Map<string, TimingRow>();

  for (const [name, entry] of Object.entries(entries)) {
    const split = name.indexOf("/");

    const groupName = split === -1 ? name : name.slice(0, split);
    let group = groups.get(groupName);

    if (!group) {
      group = { name: groupName, ms: 0, children: [] };
      groups.set(groupName, group);
      rows.push(group);
    }

    if (split === -1) {
      group.ms += entry.ms;
      group.count = entry.count;
      continue;
    }

    group.children.push({ name: name.slice(split + 1), ms: entry.ms, count: entry.count, children: [] });

    // Stages time their parent directly, so only work groups total their children
    if (sorted) group.ms += entry.ms;
  }

  if (sorted) {
    const byTime = (left: TimingRow, right: TimingRow): number => right.ms - left.ms;

    rows.sort(byTime);
    for (const row of rows) row.children.sort(byTime);
  }

  return rows;
}

export function renderTimings(timings: Timings, colorized = false): string {
  const sections: Array<[string, TimingRow[], boolean]> = [
    ["Stages", timingRows(timings.stages, false), false],
    ["Work, summed across threads", timingRows(timings.work, true), true],
  ];

  const flat = sections.flatMap(([, rows]) => rows.flatMap((row) => [row, ...row.children]));
  const nameWidth = Math.max(...flat.map((row) => row.name.length), 0) + 4;
  const timeWidth = Math.max(...flat.map((row) => row.ms.toFixed(1).length), 0) + 2;

  const lines = [colorized ? paint("Timings:", ANSI.bold) : "Timings:"];

  for (const [title, rows, showCounts] of sections) {
    if (rows.length === 0) continue;

    lines.push(`  ${colorized ? paint(title, ANSI.bold) : title}`);

    const push = (row: TimingRow, depth: number): void => {
      const indent = "  ".repeat(depth + 2);
      const label = row.name.padEnd(nameWidth - depth * 2);
      const time = `${row.ms.toFixed(1)}ms`.padStart(timeWidth + 2);
      const count = showCounts && row.count !== undefined && row.children.length === 0 ? `  ${row.count}x` : "";

      lines.push(`${indent}${label}${time}${colorized && count ? paint(count, ANSI.dim) : count}`);
    };

    for (const row of rows) {
      push(row, 0);
      for (const item of row.children) push(item, 1);
    }
  }

  return lines.join("\n");
}

function escapeWorkflowData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeWorkflowProperty(value: string): string {
  return escapeWorkflowData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

export function renderAnnotations(report: ScanReport): string {
  return report.diagnostics
    .map((diagnostic) => {
      const level = diagnostic.severity === "error" ? "error" : "warning";
      const properties = [
        `file=${escapeWorkflowProperty(diagnostic.file)}`,
        `line=${diagnostic.location.line}`,
        `col=${diagnostic.location.column}`,
        `endLine=${diagnostic.location.endLine}`,
        `endColumn=${diagnostic.location.endColumn}`,
        `title=${escapeWorkflowProperty(diagnostic.rule)}`,
      ].join(",");
      return `::${level} ${properties}::${escapeWorkflowData(diagnostic.message)}`;
    })
    .join("\n");
}
