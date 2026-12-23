import {
  activate,
  calledFunctions,
  parameterArgument,
  resolveValue,
  stringText,
  type CodeScope,
  type CodeValue,
} from "../ast/called-code";
import { localValueBinding, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { ancestors, nodeKey } from "../ast/walk";
import { normalizeRequireTarget, resolveModuleReference } from "../module-resolution";
import type { SyntaxNode } from "../syntax";
import type { FunctionInfo, RuleContext } from "../types";
import {
  CONDITIONAL_TYPES,
  containsNode,
  declarationNames,
  isBindingShadowedBetween,
  isNameShadowedBetween,
} from "./helpers";
import { operatorOf } from "./or-default-after-arithmetic";

function moduleDeclarationNames(node: SyntaxNode): string[] {
  if (node.type === "variable_declaration") return declarationNames(node);

  const name = node.namedChildren[0];
  return node.type === "function_declaration" &&
    /^local\b/.test(node.text) &&
    name?.type === "identifier"
    ? [name.text]
    : [];
}

const moduleVariableNamesCache = new WeakMap<SyntaxNode, Set<string>>();

function moduleVariableNames(context: RuleContext): Set<string> {
  const cached = moduleVariableNamesCache.get(context.root);
  if (cached) return cached;

  const names = new Set<string>();
  for (const node of context.walk(context.root)) {
    if (context.nearestFunction(node)) continue;
    for (const name of moduleDeclarationNames(node)) names.add(name);
  }

  moduleVariableNamesCache.set(context.root, names);
  return names;
}

const moduleServiceLocalsCache = new WeakMap<SyntaxNode, Map<string, string>>();

// Module locals bound to `game:GetService("Name")`, by local name
function moduleServiceLocals(context: RuleContext): Map<string, string> {
  const cached = moduleServiceLocalsCache.get(context.root);
  if (cached) return cached;

  const services = new Map<string, string>();
  for (const node of context.walk(context.root)) {
    if (node.type !== "variable_declaration" || context.nearestFunction(node))
      continue;

    const match = node.text.match(
      /^\s*local\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[A-Za-z_][A-Za-z0-9_]*\s*)?=\s*game\s*:\s*GetService\s*\(\s*["']([A-Za-z]+)["']\s*\)\s*$/,
    );
    if (match) services.set(match[1], match[2]);
  }

  moduleServiceLocalsCache.set(context.root, services);
  return services;
}

const moduleInvariantsCache = new WeakMap<SyntaxNode, Set<string>>();

/** Module-level names that keep one value once the module has loaded */
export function moduleInvariantVariables(context: RuleContext): Set<string> {
  const cached = moduleInvariantsCache.get(context.root);
  if (cached) return cached;

  const declarations = new Map<string, SyntaxNode>();
  const reassigned = new Set<string>();

  for (const node of context.walk(context.root)) {
    const owner = context.nearestFunction(node);

    if (
      (node.type === "variable_declaration" || node.type === "function_declaration") &&
      !owner
    ) {
      for (const name of moduleDeclarationNames(node)) declarations.set(name, node);

      continue;
    }

    // Assignments while the module loads finish before any render reads the value
    if (
      (node.type !== "assignment_statement" && node.type !== "update_statement") ||
      node.parent?.type === "variable_declaration" ||
      !owner
    )
      continue;

    const variableList = node.namedChildren.find(
      (child) => child.type === "variable_list",
    );

    for (const target of variableList?.namedChildren ?? []) {
      if (target.type === "identifier") reassigned.add(target.text);
    }
  }

  const invariants = new Set(
    [...declarations.keys()].filter((name) => !reassigned.has(name)),
  );
  moduleInvariantsCache.set(context.root, invariants);
  return invariants;
}

function loadTimeFieldCondition(
  condition: SyntaxNode,
): { root: string; field: string } | null {
  const [root, field] = condition.namedChildren;

  return condition.type === "dot_index_expression" &&
    root?.type === "identifier" &&
    field?.type === "identifier"
    ? { root: root.text, field: field.text }
    : null;
}

const loadTimeImportsCache = new WeakMap<SyntaxNode, Map<string, Set<string>>>();

// Module-level requires of tables whose fields are fixed once loaded, such as flag modules
function loadTimeFieldImports(context: RuleContext): Map<string, Set<string>> {
  const cached = loadTimeImportsCache.get(context.root);
  if (cached) return cached;

  const result = new Map<string, Set<string>>();

  for (const node of context.walk(context.root)) {
    if (node.type !== "variable_declaration" || context.nearestFunction(node))
      continue;

    const match = node.text.match(
      /^\s*local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\((.*?)\)\s*$/s,
    );

    if (!match) continue;

    const fields = resolveModuleReference(
      normalizeRequireTarget(match[2], context),
      context.project.loadTimeModuleFields,
    );

    if (fields) result.set(match[1], fields);
  }

  loadTimeImportsCache.set(context.root, result);
  return result;
}

const unstableLocalNamesCache = new WeakMap<FunctionInfo, Set<string>>();

function unstableLocalNames(fn: FunctionInfo, context: RuleContext): Set<string> {
  const cached = unstableLocalNamesCache.get(fn);
  if (cached) return cached;

  // The model stores stability by name, so redeclarations and writes invalidate that proof
  const declared = new Set<string>();
  const unstable = new Set<string>();
  for (const node of context.walk(fn.node)) {
    if (
      node.type === "variable_declaration" &&
      context.nearestFunction(node) === fn
    ) {
      for (const name of declarationNames(node)) {
        if (declared.has(name)) unstable.add(name);
        declared.add(name);
      }
    }
    if (
      (node.type !== "assignment_statement" && node.type !== "update_statement") ||
      node.parent?.type === "variable_declaration"
    )
      continue;
    const variables = node.namedChildren.find(
      (child) => child.type === "variable_list",
    );
    for (const target of variables?.namedChildren ?? []) {
      if (target.type === "identifier") unstable.add(target.text);
    }
  }
  unstableLocalNamesCache.set(fn, unstable);
  return unstable;
}

export function moduleNameIsUnshadowed(
  name: string,
  node: SyntaxNode,
  fn: FunctionInfo | null,
  context: RuleContext,
): boolean {
  let owner: FunctionInfo | null = fn;
  while (owner) {
    if (
      owner.parameters.includes(name) ||
      isBindingShadowedBetween(node, owner, name)
    )
      return false;
    owner = context.nearestFunction(owner.node);
  }
  return true;
}

// Engine flags and session facts that cannot change while the place runs. Dynamic
// flags (DF*) can be updated live, so they stay dynamic
const FLAG_GETTER_METHODS = new Set([
  "GetFastFlag",
  "GetFastInt",
  "GetFastString",
  "DefineFastFlag",
  "DefineFastInt",
  "DefineFastString",
  "GetEngineFeature",
]);
const SESSION_INVARIANT_METHODS = new Set(["IsStudio", "IsClient", "IsServer"]);
const COMPARISON_OPERATORS = new Set(["and", "or", "==", "~=", "<", "<=", ">", ">="]);
const LITERAL_TYPES = new Set(["true", "false", "nil", "number", "string"]);
const MAX_CALLS = 12;

function isModuleRoot(name: string, node: SyntaxNode, fn: FunctionInfo | null, context: RuleContext): boolean {
  return moduleInvariantVariables(context).has(name) && moduleNameIsUnshadowed(name, node, fn, context);
}

function fixedString(node: SyntaxNode | undefined, scope: CodeScope): string | null {
  const value = node && resolveValue(node, scope);
  return value?.node.type === "string" ? stringText(value.node) : null;
}

function isFixedMethodCall(call: SyntaxNode, fn: FunctionInfo | null, scope: CodeScope, calls: number): boolean {
  const { context } = scope;
  const [receiver, method] = call.namedChildren[0].namedChildren;
  const args = context.callArguments(call);
  if (!receiver || !method || !args.every((argument) => isFixedValue(argument, fn, scope, calls))) return false;

  if (receiver.type === "identifier") {
    const isGame =
      receiver.text === "game" &&
      !moduleVariableNames(context).has("game") &&
      moduleNameIsUnshadowed("game", call, fn, context);

    if (isGame && FLAG_GETTER_METHODS.has(method.text)) {
      const flagName = fixedString(args[0], scope);
      return flagName !== null && !flagName.startsWith("DF");
    }

    if (isModuleRoot(receiver.text, call, fn, context) && moduleServiceLocals(context).get(receiver.text) === "RunService")
      return SESSION_INVARIANT_METHODS.has(method.text) && args.length === 0;
  }

  // String methods depend on nothing but the string and their arguments
  return fixedString(receiver, scope) !== null;
}

/** The conditions of an if that decide whether a node inside it runs */
export function guardConditions(controlFlow: SyntaxNode, node: SyntaxNode): SyntaxNode[] {
  const condition = controlFlow.namedChildren[0];
  if (!condition) return [];

  if (controlFlow.type !== "if_statement" && controlFlow.type !== "if_expression")
    return [condition];

  if (containsNode(condition, node)) return [];

  const conditions = [condition];
  for (const clause of controlFlow.namedChildren.slice(1)) {
    if (clause.startIndex > node.startIndex) break;
    if (clause.type !== "elseif_statement" && clause.type !== "elseif_clause")
      continue;
    const clauseCondition = clause.namedChildren[0];
    if (clauseCondition && !containsNode(clauseCondition, node))
      conditions.push(clauseCondition);
  }
  return conditions;
}

// A return behind a condition is only fixed when the condition is too
function returnsFixedValue(value: CodeValue, call: SyntaxNode, caller: CodeScope, calls: number): boolean {
  const scope = activate(value, call, caller);
  if (!scope) return false;

  const { context } = scope;
  const { fn } = scope.activations[0];
  const returns = [...context.walk(fn.node)].filter(
    (node) => node.type === "return_statement" && context.nearestFunction(node) === fn,
  );

  return returns.length > 0 && returns.every((node) => {
    const returned = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    if (returned && !isFixedValue(returned, fn, scope, calls)) return false;

    return ancestors(node)
      .filter((ancestor) => containsNode(fn.node, ancestor) && CONDITIONAL_TYPES.has(ancestor.type))
      .every((ancestor) =>
        ancestor.type === "if_statement" &&
        guardConditions(ancestor, node).every((condition) => isFixedValue(condition, fn, scope, calls)));
  });
}

function isFixedCall(call: SyntaxNode, fn: FunctionInfo | null, scope: CodeScope, calls: number): boolean {
  if (call.namedChildren[0]?.type === "method_index_expression") return isFixedMethodCall(call, fn, scope, calls);

  let root = call.childForFieldName("name");
  while (root?.type === "dot_index_expression") root = root.namedChildren[0] ?? null;
  if (root?.type !== "identifier" || !isModuleRoot(root.text, call, fn, scope.context)) return false;

  const functions = calledFunctions(call, scope);
  return functions.length > 0 && functions.every((value) => returnsFixedValue(value, call, scope, calls));
}

// A local of the function that built this one, such as a flag getter factory that runs while the module loads
function isFixedOuterLocal(node: SyntaxNode, fn: FunctionInfo | null, scope: CodeScope): boolean {
  const { context } = scope;
  const declaration = resolveLocalValue(context, node)?.value;
  const owner = declaration && context.nearestFunction(declaration);
  const activation = scope.activations.find((candidate) => candidate.fn === owner);

  return Boolean(
    owner && owner !== fn && activation &&
      !activation.caller.context.nearestFunction(activation.call) &&
      !unstableLocalNames(owner, context).has(node.text),
  );
}

/**
 * Whether an expression has the same value on every render, because it only depends on literals, values
 * set while modules load, and engine facts that can't change while the place runs
 */
export function isFixedValue(
  expression: SyntaxNode,
  fn: FunctionInfo | null,
  scope: CodeScope,
  calls = 0,
): boolean {
  if (calls > MAX_CALLS) return false;

  const { context } = scope;
  const node = unwrapExpression(expression);
  const isFixed = (child: SyntaxNode): boolean => isFixedValue(child, fn, scope, calls);

  if (LITERAL_TYPES.has(node.type)) return true;
  if (node.type === "unary_expression") return operatorOf(node) === "not" && node.namedChildren.every(isFixed);
  if (node.type === "binary_expression")
    return COMPARISON_OPERATORS.has(operatorOf(node) ?? "") && node.namedChildren.every(isFixed);
  if (node.type === "if_expression")
    return node.namedChildren.every((child) =>
      ["elseif_clause", "else_clause"].includes(child.type) ? child.namedChildren.every(isFixed) : isFixed(child));
  if (node.type === "function_call") return isFixedCall(node, fn, scope, calls + 1);

  const member = loadTimeFieldCondition(node);
  if (member)
    return (
      isModuleRoot(member.root, node, fn, context) &&
      Boolean(loadTimeFieldImports(context).get(member.root)?.has(member.field))
    );

  if (node.type !== "identifier") return false;

  const name = node.text;
  if (isModuleRoot(name, node, fn, context) || isFixedOuterLocal(node, fn, scope)) return true;

  const argument = parameterArgument(node, scope);
  if (argument) {
    const { value } = argument;
    return !value || isFixedValue(value.node, value.scope.context.nearestFunction(value.node), value.scope, calls + 1);
  }

  if (!fn || unstableLocalNames(fn, context).has(name)) return false;

  const local = localValueBinding(context, node);
  if (local?.returnIndex === 0 && context.nearestFunction(local.value) === fn &&
    isFixedValue(local.value, fn, scope, calls + 1))
    return true;

  return !isNameShadowedBetween(node, fn, name) &&
    Boolean(context.model.stableVariablesByFunction.get(nodeKey(fn.node))?.has(name));
}
