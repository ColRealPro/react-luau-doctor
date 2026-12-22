import crypto from "node:crypto";
import type { SyntaxTree } from "./syntax";
import { forgetFoundModules } from "./dependency-modules";
import { createRuleContext } from "./ast/context";
import { buildReactModel } from "./ast/react-model";
import { effectiveSeverity } from "./config";
import { createInlineSuppressionChecker } from "./inline-disables";
import { parseLuau } from "./parser";
import { rules } from "./rules";
import { parseErrors } from "./rules/parse-errors";
import { timeWork } from "./timings";

import type {
  Category,
  Diagnostic,
  DiagnosticInput,
  DoctorConfig,
  ProjectModel,
  Severity,
  SourceFile,
  RuleDefinition,
} from "./types";

const SEVERITY_RANK: Record<Severity, number> = {
  suggestion: 0,
  warning: 1,
  error: 2,
};

export interface ReactFileAnalysisInput {
  absolutePath: string;
  relativePath: string;
  source: string;
  forceScan: boolean;
  project: ProjectModel;
  config: DoctorConfig;
  categories?: Category[];
  minSeverity: Severity;
  respectInlineDisables: boolean;
  lsp?: boolean;
}

export interface ReactFileAnalysisResult {
  relativePath: string;
  isReactFile: boolean;
  scanned: boolean;
  diagnostics: Diagnostic[];
  unverified?: boolean;
}

function diagnosticId(
  file: string,
  rule: string,
  startIndex: number,
  message: string,
): string {
  return crypto
    .createHash("sha256")
    .update(`${file}\0${rule}\0${startIndex}\0${message}`)
    .digest("hex")
    .slice(0, 16);
}

function nodeLocation(node: DiagnosticInput["node"]): Diagnostic["location"] {
  return {
    line: node.startPosition.row + 1,
    column: node.startPosition.column + 1,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column + 1,
  };
}

function sameLocation(
  left: Diagnostic["location"],
  right: Diagnostic["location"],
): boolean {
  return (
    left.line === right.line &&
    left.column === right.column &&
    left.endLine === right.endLine &&
    left.endColumn === right.endColumn
  );
}

function removeSupersededDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return diagnostics.filter((diagnostic) => {
    if (diagnostic.rule !== "react-luau/rerender-high-frequency-state")
      return true;

    return !diagnostics.some(
      (candidate) =>
        candidate.rule === "react-luau/prefer-binding-over-state" &&
        sameLocation(candidate.location, diagnostic.location) &&
        SEVERITY_RANK[candidate.severity] >= SEVERITY_RANK[diagnostic.severity],
    );
  });
}

function toDiagnostic(
  file: SourceFile,
  ruleId: string,
  category: Diagnostic["category"],
  severity: Severity,
  input: DiagnosticInput,
): Diagnostic {
  const node = input.node;
  const highlights = input.highlights?.map(nodeLocation);

  return {
    id: diagnosticId(file.relativePath, ruleId, node.startIndex, input.message),
    rule: ruleId,
    category,
    severity: input.severity ?? severity,
    message: input.message,
    summary: input.summary,
    explanation: input.explanation,
    help: input.help,
    caveat: input.caveat,
    file: file.relativePath,
    location: nodeLocation(node),
    highlights: highlights && highlights.length > 0 ? highlights : undefined,
    fixPreview: input.fixPreview,
    rootCause: input.rootCause,
    callPath: input.callPath,

    editorRanges: input.editorRanges?.map(({ node, summary }) => ({
      location: nodeLocation(node),
      summary,
    })),
  };
}

export async function analyzeReactFile(
  input: ReactFileAnalysisInput,
  tree?: SyntaxTree,
  selectedRules: readonly RuleDefinition[] = rules,
): Promise<ReactFileAnalysisResult> {
  // Files can change between two analyses in the editor, while a scan is one pass
  if (input.lsp) forgetFoundModules();

  const parsedTree = tree ?? (await parseLuau(input.source));

  try {
    const model = timeWork("React model", () => buildReactModel(parsedTree.rootNode, input.project, input));

    // The parser gives up without a tree on code nested too deeply, which leaves nothing to recognize React by
    const unparsed = parsedTree.rootNode.hasError && parsedTree.rootNode.namedChildren.length === 0;

    if (!input.forceScan && !model.isReactFile && !unparsed) {
      return {
        relativePath: input.relativePath,
        isReactFile: false,
        scanned: false,
        diagnostics: [],
      };
    }

    const file: SourceFile = {
      absolutePath: input.absolutePath,
      relativePath: input.relativePath,
      source: input.source,
      tree: parsedTree,
      root: parsedTree.rootNode,
      model,
      project: input.project,
    };

    const context = createRuleContext(file);
    const syntaxFindings = parsedTree.rootNode.hasError ? parseErrors.run(context) : [];

    const categorySet =
      input.categories && input.categories.length > 0
        ? new Set(input.categories)
        : null;

    const isSuppressed = input.respectInlineDisables
      ? createInlineSuppressionChecker(input.source)
      : () => false;

    const diagnostics: Diagnostic[] = [];

    for (const rule of selectedRules) {
      if (input.lsp && rule.lspEnabled === false) continue;
      if (categorySet && !categorySet.has(rule.category)) continue;

      const severity = effectiveSeverity(rule.severity, rule.id, input.config);

      if (!severity) continue;

      const findings = rule.id === parseErrors.id ? syntaxFindings : timeWork(`Rules/${rule.id}`, () => rule.run(context));

      for (const finding of findings) {
        const configuredSeverity = input.config.rules?.[rule.id];

        const diagnostic = toDiagnostic(
          file,
          rule.id,
          rule.category,
          severity,
          {
            ...finding,
            help: finding.help ?? rule.guidance?.help,

            severity:
              configuredSeverity && configuredSeverity !== "off"
                ? severity
                : finding.severity,
          },
        );

        if (
          SEVERITY_RANK[diagnostic.severity] < SEVERITY_RANK[input.minSeverity]
        )
          continue;

        if (isSuppressed(diagnostic.rule, diagnostic.location.line)) continue;

        diagnostics.push(diagnostic);
      }

      if (rule.id === "react-luau/parse-error" && findings.length > 0) break;
    }

    const filteredDiagnostics = removeSupersededDiagnostics(diagnostics);

    return {
      relativePath: input.relativePath,
      isReactFile: model.isReactFile,
      scanned: true,
      diagnostics: filteredDiagnostics,
      unverified: syntaxFindings.length > 0,
    };
  } finally {
    if (!tree) parsedTree.delete?.();
  }
}
