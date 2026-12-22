import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { isPropertyName } from "../ast/captures";
import { sameNode } from "../ast/walk";
import { callNameNode, firstFunctionArgument, functionInfoForNode } from "./helpers";

// Classes that only render, light, simulate or lay out while they are in the DataModel
const PARENT_ONLY_CLASSES = new Set([
  "Atmosphere", "BloomEffect", "BlurEffect", "ColorCorrectionEffect", "DepthOfFieldEffect", "Sky", "SunRaysEffect",
  "PointLight", "SpotLight", "SurfaceLight",
  "Attachment", "Beam", "Decal", "Fire", "Highlight", "ParticleEmitter", "SelectionBox", "Smoke", "Sparkles", "Texture", "Trail",
  "CornerWedgePart", "MeshPart", "Part", "TrussPart", "WedgePart",
  "BillboardGui", "CanvasGroup", "Frame", "ImageButton", "ImageLabel", "ScreenGui", "ScrollingFrame", "SurfaceGui", "TextBox",
  "TextButton", "TextLabel", "VideoFrame", "ViewportFrame",
  "UIAspectRatioConstraint", "UICorner", "UIFlexItem", "UIGradient", "UIGridLayout", "UIListLayout", "UIPadding", "UIScale",
  "UISizeConstraint", "UIStroke", "UITextSizeConstraint",
  "Weld", "WeldConstraint",
]);

const HOOKS_WITH_DEPENDENCIES = new Set(["React.useEffect", "React.useLayoutEffect", "React.useMemo", "React.useCallback"]);

type Use = "parented" | "configured" | "neutral" | "escapes" | { ref: string };

function isAssignmentTarget(node: SyntaxNode): boolean {
  return node.parent?.type === "variable_list" && node.parent.parent?.type === "assignment_statement";
}

// Whether a value is only tested, as in `if ref.current then`, so it cannot escape
function isTested(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (["if_statement", "elseif_statement", "while_statement"].includes(parent.type)) return sameNode(parent.namedChildren[0], node);
  if (parent.type === "unary_expression") return true;
  if (parent.type !== "binary_expression") return false;

  const operator = parent.children.find((child) => ["==", "~=", "and", "or"].includes(child.type))?.type;
  if (operator === "==" || operator === "~=") return parent.namedChildren.some((side) => side.type === "nil");
  return (operator === "and" || operator === "or") && isTested(parent);
}

function isTweenServiceCreate(call: SyntaxNode, context: RuleContext): boolean {
  const callee = call.namedChildren[0];
  if (callee?.type !== "method_index_expression" || callee.namedChildren[1]?.text !== "Create") return false;
  const receiver = callee.namedChildren[0];
  const value = receiver && resolveLocalValue(context, receiver)?.value;
  return Boolean(value && /^game\s*:\s*GetService\s*\(\s*["']TweenService["']\s*\)$/.test(value.text.trim()));
}

function refRoot(node: SyntaxNode, refs: Set<string>): string | null {
  if (node.type !== "dot_index_expression" || node.namedChildren[1]?.text !== "current") return null;
  const root = node.namedChildren[0];
  return root?.type === "identifier" && refs.has(root.text) ? root.text : null;
}

function useOf(node: SyntaxNode, refs: Set<string>, context: RuleContext): Use {
  const parent = node.parent;
  if (!parent) return "escapes";

  if (parent.type === "dot_index_expression" && sameNode(parent.namedChildren[0], node)) {
    if (!isAssignmentTarget(parent)) return "neutral";
    return parent.namedChildren[1]?.text === "Parent" ? "parented" : "configured";
  }
  if (parent.type === "method_index_expression" && sameNode(parent.namedChildren[0], node)) return "neutral";
  if (parent.type === "arguments") {
    const call = parent.parent;
    return call && sameNode(parent.namedChildren[0], node) && isTweenServiceCreate(call, context) ? "configured" : "escapes";
  }
  if (isAssignmentTarget(node) || isTested(node)) return "neutral";

  if (parent.type === "expression_list" && parent.parent?.type === "assignment_statement" && parent.namedChildren.length === 1) {
    const targets = parent.parent.namedChildren.find((child) => child.type === "variable_list")?.namedChildren ?? [];
    const ref = targets.length === 1 ? refRoot(unwrapExpression(targets[0]!), refs) : null;
    if (ref) return { ref };
  }

  return "escapes";
}

function isDependencyEntry(node: SyntaxNode, context: RuleContext): boolean {
  const table = node.parent?.type === "field" ? node.parent.parent : null;
  const call = table?.parent?.type === "arguments" ? table.parent.parent : null;
  if (!table || !call || table.type !== "table_constructor") return false;
  const args = context.callArguments(call);
  return sameNode(args.at(-1), table) && HOOKS_WITH_DEPENDENCIES.has(context.resolveCallPath(context.getCallPath(call) ?? ""));
}

function declaresName(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "parameter" || parent.type === "for_numeric_clause") return true;
  if (parent.type === "function_declaration") return sameNode(parent.namedChildren[0], node);
  return parent.type === "variable_list" && (parent.parent?.type === "for_generic_clause" || parent.parent?.parent?.type === "variable_declaration");
}

// Every use of a name in scope, or null when the scope binds the name more than once, since then a use could be another value
function identifierUses(scope: SyntaxNode, name: string, context: RuleContext): SyntaxNode[] | null {
  const uses: SyntaxNode[] = [];
  let declarations = 0;

  for (const node of context.walk(scope)) {
    if (node.type !== "identifier" || node.text !== name || isPropertyName(node)) continue;
    if (declaresName(node)) declarations += 1;
    else uses.push(node);
  }

  return declarations === 1 ? uses : null;
}

// Follows every use of the ref through the component, since another effect usually does the work on it
function refFate(ref: string, owner: FunctionInfo, refs: Set<string>, context: RuleContext): Use[] | null {
  const uses = identifierUses(owner.node, ref, context);
  if (!uses) return null;

  const fates: Use[] = [];
  for (const use of uses) {
    if (isDependencyEntry(use, context)) continue;
    const current = use.parent;
    if (!current || !refRoot(current, refs)) return null;
    fates.push(useOf(current, refs, context));
  }

  return fates;
}

function createdClass(value: SyntaxNode | undefined, context: RuleContext): string | null {
  if (value?.type !== "function_call" || context.resolveCallPath(context.getCallPath(value) ?? "") !== "Instance.new") return null;
  const args = context.callArguments(value);
  const className = args.length === 1 && args[0]!.type === "string" ? args[0]!.text.slice(1, -1) : null;
  return className && PARENT_ONLY_CLASSES.has(className) ? className : null;
}

export const noUnparentedInstance: RuleDefinition = {
  id: "react-luau/no-unparented-instance",
  category: "Effects",
  severity: "warning",
  description: "An effect configures a new Instance that is never parented, so it has no visible effect",

  guidance: {
    explanation: "Roblox only shows lights, post effects and GUI objects that are parented into the game. Without a Parent this one exists in memory but never appears",
    help: "Set its Parent, and destroy it in the effect's cleanup",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      if (path !== "React.useEffect" && path !== "React.useLayoutEffect") continue;
      const callback = functionInfoForNode(context, firstFunctionArgument(context, call));
      const owner = context.nearestFunction(call);
      if (!callback?.body || !owner) continue;
      const refs = context.model.refVariablesByFunction.get(owner.node.id) ?? new Set<string>();

      for (const statement of context.walk(callback.body)) {
        if (statement.type !== "variable_declaration") continue;
        const assignment = statement.namedChildren.find((child) => child.type === "assignment_statement");
        const targets = assignment?.namedChildren.find((child) => child.type === "variable_list")?.namedChildren ?? [];
        const values = assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
        const className = targets.length === 1 && values.length === 1 ? createdClass(unwrapExpression(values[0]!), context) : null;
        if (!className || targets[0]!.type !== "identifier") continue;

        const uses = identifierUses(callback.node, targets[0]!.text, context);
        if (!uses) continue;

        const fates = uses.map((use) => useOf(use, refs, context));
        const refFates = fates.flatMap((fate) => typeof fate === "object" ? refFate(fate.ref, owner, refs, context) ?? ["escapes" as const] : []);
        const all = [...fates.filter((fate) => typeof fate !== "object"), ...refFates];
        if (all.some((fate) => fate === "parented" || fate === "escapes") || !all.includes("configured")) continue;

        diagnostics.push({
          node: callNameNode(values[0]!),
          severity: "warning",
          message: `This ${className} never gets a Parent`,
        });
      }
    }

    return diagnostics;
  },
};
