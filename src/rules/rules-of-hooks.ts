import {
  moduleKeys,
  normalizeRequireTarget,
  resolveModuleReference,
} from "../module-resolution";

import type { SyntaxNode } from "../syntax";

import type {
  ConditionalHookModeSummary,
  DiagnosticInput,
  FixPreview,
  FunctionInfo,
  RuleContext,
  RuleDefinition,
} from "../types";

import { nodeKey } from "../ast/walk";
import { reactApiPath, resolveLocalFunction, unwrapExpression } from "../ast/local-values";
import { operatorOf } from "./or-default-after-arithmetic";

import {
  branchContaining,
  callNameNode,
  CONDITIONAL_TYPES,
  containsNode,
  declarationNames,
  findAncestorBetween,
  isBindingShadowedBetween,
  isHookPath,
  isNameShadowedBetween,
  isNestedInsideFunction,
} from "./helpers";

type HookModeStability = "stable" | "unknown" | "unstable";

function staticIterationImports(
  context: RuleContext,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();

  for (const node of context.walk(context.root)) {
    if (node.type !== "variable_declaration") continue;

    const match = node.text.match(
      /^\s*local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\((.*?)\)\s*$/s,
    );

    if (!match) continue;

    const summary = resolveModuleReference(
      normalizeRequireTarget(match[2], context),
      context.project.staticIterationTables,
    );

    if (summary) result.set(match[1], summary);
  }

  return result;
}

function hookModuleImports(context: RuleContext): {
  ignored: Set<string>;
  capitalized: Set<string>;
} {
  const ignored = new Set<string>();
  const capitalized = new Set<string>();

  for (const node of context.walk(context.root)) {
    if (node.type !== "variable_declaration") continue;

    const match = node.text.match(
      /^\s*local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\((.*?)\)\s*$/s,
    );

    if (!match || !/^[uU]se[A-Z0-9_]/.test(match[1])) continue;

    const kind = resolveModuleReference(
      normalizeRequireTarget(match[2], context),
      context.project.reactHookModules,
    );

    if (kind === false) ignored.add(match[1]);
    // A capitalized import such as UseStore only counts when its module is a known hook,
    // since game code often names plain actions like UseItem
    else if (kind === true && match[1].startsWith("U")) capitalized.add(match[1]);
  }

  return { ignored, capitalized };
}

// A local function named like a hook that calls no hooks, even through other
// local helpers, cannot change the hook sequence wherever it is called
function hookFreeLocalHelpers(
  context: RuleContext,
  isHookCall: (rawPath: string, call: SyntaxNode) => boolean,
): (call: SyntaxNode) => boolean {
  const results = new Map<number, boolean>();

  const helperOf = (call: SyntaxNode): FunctionInfo | null => {
    const callee = call.namedChildren[0];
    return callee?.type === "identifier" ? resolveLocalFunction(context, callee) : null;
  };

  const isHookFree = (helper: FunctionInfo): boolean => {
    const key = helper.node.id;
    const known = results.get(key);
    if (known !== undefined) return known;

    // Recursion is not proven hook-free
    results.set(key, false);

    let hookFree = Boolean(helper.body);
    for (const node of helper.body ? context.walk(helper.body) : []) {
      if (node.type !== "function_call") continue;
      const rawPath = context.getCallPath(node);
      if (!rawPath || !isHookCall(rawPath, node)) continue;

      const nested = helperOf(node);
      if (nested && isHookFree(nested)) continue;

      hookFree = false;
      break;
    }

    results.set(key, hookFree);
    return hookFree;
  };

  return (call) => {
    const helper = helperOf(call);
    return Boolean(helper && isHookFree(helper));
  };
}

function conditionalHookModeImports(
  context: RuleContext,
): Map<string, ConditionalHookModeSummary> {
  const result = new Map<string, ConditionalHookModeSummary>();

  for (const node of context.walk(context.root)) {
    if (node.type !== "variable_declaration") continue;

    const match = node.text.match(
      /^\s*local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\((.*?)\)\s*$/s,
    );

    if (!match) continue;

    const summary = resolveModuleReference(
      normalizeRequireTarget(match[2], context),
      context.project.conditionalHookModes,
    );

    if (summary) result.set(match[1], summary);
  }

  return result;
}

function currentConditionalHookMode(
  context: RuleContext,
): ConditionalHookModeSummary | null {
  for (const key of moduleKeys(context.relativePath)) {
    const summary = context.project.conditionalHookModes.get(key);

    if (summary) return summary;
  }

  return null;
}

function controlledParameterIndex(
  controlFlow: SyntaxNode,
  fn: FunctionInfo,
  summary: ConditionalHookModeSummary,
  node: SyntaxNode,
): number | null {
  if (controlFlow.type !== "if_statement") return null;

  const conditions = guardConditions(controlFlow, node);
  if (conditions.length === 0) return null;

  const variables = { ...summary.conditionVariables };
  // Keep a direct parameter fallback for older or externally constructed summaries
  for (const index of summary.parameterIndexes) {
    const name = fn.parameters[index];
    if (name) variables[name] ??= index;
  }

  const indexes = conditions.map((condition) => {
    for (const [name, index] of Object.entries(variables)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const patterns = [
        new RegExp(`^(?:not\\s+)?${escaped}\\s*$`),
        new RegExp(`^${escaped}\\s*(?:==|~=)\\s*(?:true|false|nil)\\s*$`),
        new RegExp(`^(?:true|false|nil)\\s*(?:==|~=)\\s*${escaped}\\s*$`),
      ];
      if (patterns.some((pattern) => pattern.test(condition.text.trim())))
        return index;
    }
    return null;
  });

  return indexes.every((index) => index !== null) ? indexes[0] : null;
}

function dynamicHookModeFixPreview(
  hookName: string,
  argumentText: string,
): FixPreview {
  return {
    kind: "pattern",
    before: `local value = ${hookName}(${argumentText})`,
    after: `local value = ${hookName}(${argumentText}) -- keep the hook-topology mode stable for this instance`,
    note: "A custom hook may choose different internal hooks only when the value controlling that choice stays stable for the lifetime of the component instance.",
  };
}

function unwrapIteratorExpression(text: string): string {
  let current = text.trim();
  const wrapper = current.match(/^(?:pairs|ipairs)\s*\((.*)\)$/s);

  if (wrapper) current = wrapper[1].trim();

  return current;
}

function declarationExpressions(node: SyntaxNode): SyntaxNode[] {
  if (node.type !== "variable_declaration") return [];

  const assignment = node.namedChildren.find(
    (child) => child.type === "assignment_statement",
  );

  const expressionList = assignment?.namedChildren.find(
    (child) => child.type === "expression_list",
  );

  return expressionList?.namedChildren ?? [];
}

function isEmptyTable(node: SyntaxNode | undefined): boolean {
  return Boolean(
    node?.type === "table_constructor" &&
    node.namedChildren.every((child) => child.type !== "field"),
  );
}

function tableConstructorHasStableArity(node: SyntaxNode): boolean {
  if (node.type !== "table_constructor") return false;

  const fields = node.namedChildren.filter((child) => child.type === "field");

  if (fields.length === 0) return true;

  // Luau varargs, and a function call in the final list field, can contribute a
  // render-varying number of array entries. `{...}` is the real-world Jecs case
  // that motivated this distinction.
  if (
    fields.some((field) =>
      [...field.namedChildren].some(
        (child) => child.type === "vararg_expression",
      ),
    )
  )
    return false;

  const last = fields.at(-1);

  return !last?.namedChildren.some((child) => child.type === "function_call");
}

function stableShapeVariablesByFunction(
  context: RuleContext,
): Map<number, Set<string>> {
  const stable = new Map<number, Set<string>>();
  const functionsByName = new Map<string, FunctionInfo>();

  for (const fn of context.model.functions) {
    stable.set(nodeKey(fn.node), new Set<string>());

    if (fn.name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(fn.name))
      functionsByName.set(fn.name, fn);
  }

  const namesFor = (fn: FunctionInfo): Set<string> => {
    const key = nodeKey(fn.node);
    const names = stable.get(key) ?? new Set<string>();
    stable.set(key, names);

    return names;
  };

  // A table constructed in the function has a fixed literal shape. More importantly for
  // React code, an empty-dependency useMemo explicitly captures one value for the entire
  // component lifetime. If that captured value is later iterated to create hooks, the
  // iteration source itself does not change between renders unless user code mutates it.
  for (const declaration of context.walk(context.root)) {
    if (declaration.type !== "variable_declaration") continue;

    const owner = context.nearestFunction(declaration);

    if (!owner) continue;

    const names = declarationNames(declaration);
    const expressions = declarationExpressions(declaration);

    for (let index = 0; index < names.length; index += 1) {
      const expression = expressions[index] ?? expressions[0];

      if (!expression) continue;

      if (
        expression.type === "table_constructor" &&
        tableConstructorHasStableArity(expression)
      ) {
        namesFor(owner).add(names[index]);
        continue;
      }

      if (expression.type !== "function_call") continue;

      const rawPath = context.getCallPath(expression);

      if (!rawPath || context.resolveCallPath(rawPath) !== "React.useMemo")
        continue;

      const args = context.callArguments(expression);

      if (isEmptyTable(args[1])) namesFor(owner).add(names[index]);
    }
  }

  const callsByLocalFunction = new Map<string, SyntaxNode[]>();

  for (const call of context.findCalls()) {
    const rawPath = context.getCallPath(call);

    if (!rawPath || !functionsByName.has(rawPath)) continue;

    const calls = callsByLocalFunction.get(rawPath) ?? [];
    calls.push(call);
    callsByLocalFunction.set(rawPath, calls);
  }

  const expressionIsStableShape = (
    expression: SyntaxNode | undefined,
    owner: FunctionInfo | null,
  ): boolean => {
    if (!expression) return false;

    if (expression.type === "table_constructor")
      return tableConstructorHasStableArity(expression);

    const text = expression.text.trim();

    if (!owner || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return false;

    return namesFor(owner).has(text);
  };

  let changed = true;

  while (changed) {
    changed = false;

    // Preserve stable-shape aliases such as `local copy = capturedDefaults`.
    for (const declaration of context.walk(context.root)) {
      if (declaration.type !== "variable_declaration") continue;

      const owner = context.nearestFunction(declaration);

      if (!owner) continue;

      const names = declarationNames(declaration);
      const expressions = declarationExpressions(declaration);

      for (let index = 0; index < names.length; index += 1) {
        const expression = expressions[index] ?? expressions[0];

        if (!expressionIsStableShape(expression, owner)) continue;

        const target = names[index];
        const ownerNames = namesFor(owner);

        if (!ownerNames.has(target)) {
          ownerNames.add(target);
          changed = true;
        }
      }
    }

    // Propagate the guarantee through local helpers only when every known call to that
    // helper supplies a stable-shape argument for the parameter. This is what makes a
    // pattern such as `getStateContainer(capturedDefaults)` safe without exempting all
    // parameter-driven loops.
    for (const [name, fn] of functionsByName) {
      const calls = callsByLocalFunction.get(name) ?? [];

      if (calls.length === 0) continue;

      for (let index = 0; index < fn.parameters.length; index += 1) {
        const allStable = calls.every((call) => {
          const caller = context.nearestFunction(call);

          return expressionIsStableShape(
            context.callArguments(call)[index],
            caller,
          );
        });

        if (!allStable) continue;

        const parameter = fn.parameters[index];

        if (!parameter) continue;

        const fnNames = namesFor(fn);

        if (!fnNames.has(parameter)) {
          fnNames.add(parameter);
          changed = true;
        }
      }
    }
  }

  return stable;
}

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

function moduleInvariantVariables(context: RuleContext): Set<string> {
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
      node.type !== "assignment_statement" ||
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

  return new Set(
    [...declarations.keys()].filter((name) => !reassigned.has(name)),
  );
}

function staticModuleTables(context: RuleContext): Set<string> {
  const candidates = new Set<string>();
  const declarations = new Set<string>();

  for (const node of context.walk(context.root)) {
    if (node.type !== "variable_declaration" || context.nearestFunction(node))
      continue;

    const names = declarationNames(node);
    const expressions = declarationExpressions(node);
    names.forEach((name, index) => {
      if (declarations.has(name)) {
        candidates.delete(name);
        return;
      }
      declarations.add(name);
      const expression = expressions[index];
      if (expression && tableConstructorHasStableArity(expression))
        candidates.add(name);
    });
  }

  // Only accept private literals whose uses cannot mutate or leak the table.
  // Aliases, writes, unknown calls, and shadowing conservatively invalidate it.
  for (const node of context.walk(context.root)) {
    if (node.type !== "identifier" || !candidates.has(node.text)) continue;
    const parent = node.parent;
    if (
      parent?.type === "variable_list" &&
      parent.parent?.parent?.type === "variable_declaration" &&
      !context.nearestFunction(node)
    ) continue;
    if (parent?.type === "unary_expression" && parent.text.trim().startsWith("#"))
      continue;
    if (
      parent?.type === "expression_list" &&
      parent.parent?.type === "for_generic_clause"
    ) continue;
    if (parent?.type === "arguments" && parent.namedChildren.length === 1) {
      const call = parent.parent;
      const path = call && context.getCallPath(call);
      if (path === "pairs" || path === "ipairs") continue;
    }
    candidates.delete(node.text);
  }

  return candidates;
}

function guardConditions(controlFlow: SyntaxNode, node: SyntaxNode): SyntaxNode[] {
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

function conditionallyContains(controlFlow: SyntaxNode, node: SyntaxNode): boolean {
  if (
    controlFlow.type === "if_statement" ||
    controlFlow.type === "if_expression"
  )
    return guardConditions(controlFlow, node).length > 0;

  if (controlFlow.type === "for_statement")
    return controlFlow.namedChildren.some(
      (child) => child.type === "block" && containsNode(child, node),
    );

  if (CONDITIONAL_TYPES.has(controlFlow.type)) return true;

  if (
    controlFlow.type !== "binary_expression" ||
    !controlFlow.children.some(
      (child) => child.type === "and" || child.type === "or",
    )
  )
    return false;

  const right =
    controlFlow.childForFieldName("right") ?? controlFlow.namedChildren[1];

  return Boolean(right && containsNode(right, node));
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
      node.type !== "assignment_statement" ||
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

function moduleNameIsUnshadowed(
  name: string,
  node: SyntaxNode,
  fn: FunctionInfo,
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

function conditionIsProvablyInvariant(
  controlFlow: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  moduleInvariants: Set<string>,
  node: SyntaxNode = controlFlow,
): boolean {
  if (!["if_statement", "if_expression", "binary_expression"].includes(controlFlow.type))
    return false;

  const conditions = guardConditions(controlFlow, node);
  if (conditions.length === 0) return false;

  return conditions.every((condition) =>
    expressionIsInvariant(condition, fn, context, moduleInvariants),
  );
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
const FLAG_GETTER_NAME = /^[Gg]et(?:FFlag|FInt|FString)(?:[A-Z0-9_]|$)/;
const COMPARISON_OPERATORS = new Set(["and", "or", "==", "~=", "<", "<=", ">", ">="]);

function isModuleRoot(
  name: string,
  node: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  moduleInvariants: Set<string>,
): boolean {
  return moduleInvariants.has(name) && moduleNameIsUnshadowed(name, node, fn, context);
}

function isUnboundGlobal(
  name: string,
  node: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
): boolean {
  return (
    !moduleVariableNames(context).has(name) &&
    moduleNameIsUnshadowed(name, node, fn, context)
  );
}

function serviceRoot(
  name: string,
  node: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  moduleInvariants: Set<string>,
): string | null {
  if (!isModuleRoot(name, node, fn, context, moduleInvariants)) return null;

  return moduleServiceLocals(context).get(name) ?? null;
}

function flagGetterIsInvariant(
  call: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  moduleInvariants: Set<string>,
): boolean {
  const callee = call.namedChildren[0];
  const args = context.callArguments(call);
  const literalArguments = args.every((argument) =>
    ["string", "number", "true", "false", "nil"].includes(unwrapExpression(argument).type),
  );

  if (callee?.type === "method_index_expression") {
    const [receiver, method] = callee.namedChildren;
    if (receiver?.type !== "identifier" || !method || !literalArguments) return false;

    if (FLAG_GETTER_METHODS.has(method.text)) {
      const flagName = args[0] && unwrapExpression(args[0]).text.replace(/^["'`]|["'`]$/g, "");
      return (
        receiver.text === "game" &&
        isUnboundGlobal("game", call, fn, context) &&
        !flagName?.startsWith("DF")
      );
    }

    return (
      SESSION_INVARIANT_METHODS.has(method.text) &&
      args.length === 0 &&
      serviceRoot(receiver.text, call, fn, context, moduleInvariants) === "RunService"
    );
  }

  if (args.length > 0 || !callee) return false;

  const path = context.getCallPath(call);
  const segments = path?.split(".") ?? [];
  const name = segments.at(-1);

  return Boolean(
    name &&
      FLAG_GETTER_NAME.test(name) &&
      segments.every((segment) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(segment)) &&
      isModuleRoot(segments[0], call, fn, context, moduleInvariants),
  );
}

function expressionIsInvariant(
  expression: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  moduleInvariants: Set<string>,
): boolean {
  const condition = unwrapExpression(expression);

  if (["true", "false", "nil", "number", "string"].includes(condition.type))
    return true;

  if (condition.type === "unary_expression") {
    const operand = condition.namedChildren[0];
    return (
      operatorOf(condition) === "not" &&
      Boolean(operand) &&
      expressionIsInvariant(operand, fn, context, moduleInvariants)
    );
  }

  if (condition.type === "binary_expression") {
    if (!COMPARISON_OPERATORS.has(operatorOf(condition) ?? "")) return false;
    return condition.namedChildren.every((operand) =>
      expressionIsInvariant(operand, fn, context, moduleInvariants),
    );
  }

  if (condition.type === "function_call")
    return flagGetterIsInvariant(condition, fn, context, moduleInvariants);

  const member = loadTimeFieldCondition(condition);

  if (member)
    return (
      isModuleRoot(member.root, condition, fn, context, moduleInvariants) &&
      Boolean(loadTimeFieldImports(context).get(member.root)?.has(member.field))
    );

  if (condition.type !== "identifier") return false;

  const root = condition.text;

  if (isModuleRoot(root, condition, fn, context, moduleInvariants)) return true;

  if (isNameShadowedBetween(condition, fn, root)) return false;
  if (unstableLocalNames(fn, context).has(root)) return false;

  return Boolean(
    context.model.stableVariablesByFunction.get(nodeKey(fn.node))?.has(root),
  );
}

interface BranchHook {
  path: string;
  rawPath: string;
}

function branchHookSequence(
  branch: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
): BranchHook[] | null {
  const hooks: BranchHook[] = [];

  for (const node of context.walk(branch)) {
    if (node.type !== "function_call") continue;

    if (context.nearestFunction(node) !== fn) continue;

    const rawPath = context.getCallPath(node);

    if (!rawPath) continue;

    const path = context.resolveCallPath(rawPath);

    if (!isHookPath(path)) continue;

    // Nested control flow inside a branch needs its own stability proof, so do
    // not call the outer branches equivalent merely because their flattened
    // hook names happen to match.
    const nestedControl = node.id === branch.id
      ? null
      : findAncestorBetween(node, branch, (ancestor) =>
          conditionallyContains(ancestor, node),
        );

    if (nestedControl || conditionallyContains(branch, node)) return null;

    hooks.push({ path, rawPath });
  }

  return hooks;
}

function ifBranchesHaveEquivalentHookTopology(
  controlFlow: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  modeHooks: (rawPath: string) => boolean,
): boolean {
  const isStatement = controlFlow.type === "if_statement";
  if (!isStatement && controlFlow.type !== "if_expression")
    return false;

  const firstBranch = isStatement
    ? controlFlow.namedChildren.find((child) => child.type === "block")
    : controlFlow.namedChildren[1];
  const elseClause = controlFlow.namedChildren.find(
    (child) => child.type === "else_statement" || child.type === "else_clause",
  );
  const lastBranch = isStatement
    ? elseClause?.namedChildren.find((child) => child.type === "block")
    : elseClause?.namedChildren[0];
  if (!firstBranch || !lastBranch) return false;

  const branches = [firstBranch];
  for (const clause of controlFlow.namedChildren) {
    if (clause.type !== "elseif_statement" && clause.type !== "elseif_clause")
      continue;
    const condition = clause.namedChildren[0];
    if (!condition) return false;
    const conditionHooks = branchHookSequence(condition, fn, context);
    if (!conditionHooks || conditionHooks.length > 0) return false;
    const branch = isStatement
      ? clause.namedChildren.find((child) => child.type === "block")
      : clause.namedChildren[1];
    if (!branch) return false;
    branches.push(branch);
  }
  branches.push(lastBranch);

  const sequences = branches.map((branch) =>
    branchHookSequence(branch, fn, context),
  );
  const first = sequences[0];
  if (!first) return false;

  if (
    !sequences.every((sequence) =>
      sequence &&
      sequence.length === first.length &&
      sequence.every((hook, index) => hook.path === first[index].path),
    )
  )
    return false;

  // A custom hook keeps its own hook order whatever its arguments, unless it is
  // known to pick its hooks from an argument
  return first.every((hook) => !modeHooks(hook.rawPath));
}

function stateModeStability(
  name: string,
  owner: FunctionInfo,
  context: RuleContext,
): HookModeStability | null {
  const binding = context.model.stateBindings.find(
    (candidate) => candidate.owner === owner && candidate.valueName === name,
  );

  if (!binding || !owner.body) return null;

  const initializerText = binding.initializer?.text.trim() ?? "nil";

  const stableLiteral =
    /^(?:true|false|nil|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/;

  let sawIndirectSetterReference = false;

  for (const node of context.walk(owner.body)) {
    if (
      node.type === "function_call" &&
      context.getCallPath(node) === binding.setterName
    ) {
      const argument = context.callArguments(node)[0];

      if (
        !argument ||
        !stableLiteral.test(initializerText) ||
        argument.text.trim() !== initializerText
      )
        return "unstable";

      continue;
    }

    if (node.type !== "identifier" || node.text !== binding.setterName)
      continue;

    if (
      node.startIndex >= binding.declaration.startIndex &&
      node.endIndex <= binding.declaration.endIndex
    )
      continue;

    if (node.parent?.type === "function_call") continue;

    sawIndirectSetterReference = true;
  }

  if (sawIndirectSetterReference) return "unknown";

  return "stable";
}

function localAliasExpression(
  name: string,
  owner: FunctionInfo,
  context: RuleContext,
): SyntaxNode | null {
  if (!owner.body) return null;

  let result: SyntaxNode | null = null;

  for (const node of context.walk(owner.body)) {
    if (
      node.type !== "variable_declaration" ||
      context.nearestFunction(node) !== owner
    )
      continue;

    const names = declarationNames(node);
    const index = names.indexOf(name);

    if (index < 0) continue;

    const expressions = declarationExpressions(node);
    const expression = expressions[index] ?? expressions[0] ?? null;

    if (result) return null;

    result = expression;
  }

  return result;
}

function modeValueStability(
  node: SyntaxNode | undefined,
  owner: FunctionInfo,
  context: RuleContext,
  moduleInvariants: Set<string>,
  depth = 0,
): HookModeStability {
  if (!node) return "stable";

  if (depth > 4) return "unknown";

  const text = node.text.trim();

  if (["true", "false", "nil"].includes(text)) return "stable";

  if (
    ["number", "string", "string_content", "function_definition"].includes(
      node.type,
    )
  )
    return "stable";

  const root = text.match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1];

  if (!root) return "unknown";

  const stateStability = stateModeStability(root, owner, context);

  if (stateStability) return stateStability;

  if (moduleInvariants.has(root)) return "stable";

  if (
    context.model.stableVariablesByFunction.get(nodeKey(owner.node))?.has(root)
  )
    return "stable";

  if (text === root) {
    const alias = localAliasExpression(root, owner, context);

    if (alias && alias.text.trim() !== root)
      return modeValueStability(
        alias,
        owner,
        context,
        moduleInvariants,
        depth + 1,
      );
  }

  return "unknown";
}

function tableFieldValue(
  table: SyntaxNode | undefined,
  accessPath: string,
): SyntaxNode | undefined {
  if (!table || accessPath === "") return table;

  if (table.type !== "table_constructor") return undefined;

  let current: SyntaxNode | undefined = table;

  for (const part of accessPath.split(".")) {
    if (!current || current.type !== "table_constructor") return undefined;

    const field: SyntaxNode | undefined = current.namedChildren.find(
      (child) => {
        if (child.type !== "field") return false;

        return (
          child.namedChildren[0]?.type === "identifier" &&
          child.namedChildren[0]?.text === part
        );
      },
    );

    if (!field) return undefined;

    current = field.namedChildren[1];
  }

  return current;
}

function controlledAccessPaths(
  summary: ConditionalHookModeSummary,
  parameterIndex: number,
): string[] {
  const paths = new Set<string>();

  for (const [conditionName, index] of Object.entries(
    summary.conditionVariables,
  )) {
    if (index !== parameterIndex) continue;

    paths.add(summary.conditionAccessPaths?.[conditionName] ?? "");
  }

  if (paths.size === 0) paths.add("");

  return [...paths];
}

function loopIterationIsProvablyStable(
  loop: SyntaxNode,
  imports: Map<string, Set<string>>,
  owner: FunctionInfo,
  stableShapes: Map<number, Set<string>>,
  moduleTables: Set<string>,
  context: RuleContext,
  moduleInvariants: Set<string>,
): boolean {
  // A fixed collection does not fix hook count when iterations can exit or skip hooks
  for (const node of context.walk(loop)) {
    if (
      !["break_statement", "continue_statement", "return_statement"].includes(
        node.type,
      )
    )
      continue;
    if (context.nearestFunction(node) !== owner) continue;

    if (node.type !== "return_statement") {
      const targetLoop = findAncestorBetween(node, owner.node, (ancestor) =>
        ["for_statement", "while_statement", "repeat_statement"].includes(ancestor.type),
      );
      if (targetLoop?.id !== loop.id) continue;
    }

    const dynamicGuard = findAncestorBetween(node, loop, (ancestor) =>
      conditionallyContains(ancestor, node) &&
      !conditionIsProvablyInvariant(ancestor, owner, context, moduleInvariants, node),
    );
    if (dynamicGuard) return false;
  }

  const numeric = loop.namedChildren.find(
    (child) => child.type === "for_numeric_clause",
  );

  if (numeric) {
    const text = numeric.text;

    const bounds = text.match(
      /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*([^,]+)\s*,\s*([^,]+)(?:\s*,\s*([^,]+))?\s*$/s,
    );

    if (
      bounds &&
      bounds
        .slice(1)
        .filter(Boolean)
        .every((value) => /^-?\d+(?:\.\d+)?$/.test(value!.trim()))
    )
      return true;
  }

  const clause = loop.namedChildren.find(
    (child) => child.type === "for_generic_clause",
  );

  const match = clause?.text.match(/\bin\s+(.+)$/s);

  if (!match) return false;

  const expression = unwrapIteratorExpression(match[1]);

  const path = expression.match(
    /^([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_.]*))?$/,
  );

  if (!path) return false;

  if (!path[2] && stableShapes.get(nodeKey(owner.node))?.has(path[1]))
    return true;

  if (!path[2] && moduleTables.has(path[1])) return true;

  const fields = imports.get(path[1]);

  if (!fields) return false;

  const propertyPath = path[2] ?? "";

  return fields.has(propertyPath);
}

interface TypeFalsiness {
  nil: boolean;
  false: boolean;
}

const ALWAYS_TRUTHY: TypeFalsiness = { nil: false, false: false };
const MAY_BE_ANYTHING: TypeFalsiness = { nil: true, false: true };

function localTypeAliases(context: RuleContext): Map<string, SyntaxNode> {
  const result = new Map<string, SyntaxNode>();

  for (const node of context.walk(context.root)) {
    if (node.type !== "type_definition") continue;
    const name = node.namedChildren[0];
    const value = node.namedChildren.at(-1);
    if (name?.type === "identifier" && value && value !== name)
      result.set(name.text, value);
  }

  return result;
}

function typeFalsiness(
  node: SyntaxNode,
  aliases: Map<string, SyntaxNode>,
  generics: Set<string>,
  depth = 0,
): TypeFalsiness {
  if (depth > 8) return MAY_BE_ANYTHING;

  const recurse = (child: SyntaxNode) =>
    typeFalsiness(child, aliases, generics, depth + 1);

  switch (node.type) {
    case "builtin_type": {
      const text = node.text.trim();
      if (text === "nil") return { nil: true, false: false };
      if (text === "boolean") return { nil: false, false: true };
      if (text === "any" || text === "unknown" || text.startsWith("typeof"))
        return MAY_BE_ANYTHING;
      return ALWAYS_TRUTHY;
    }
    case "literal_type":
      return node.namedChildren[0]?.type === "false"
        ? { nil: false, false: true }
        : ALWAYS_TRUTHY;
    case "optional_type": {
      const inner = node.namedChildren[0];
      return { nil: true, false: inner ? recurse(inner).false : true };
    }
    case "tuple_type":
      return node.namedChildren.length === 1
        ? recurse(node.namedChildren[0])
        : ALWAYS_TRUTHY;
    case "union_type":
    case "intersection_type": {
      const parts = node.namedChildren.map(recurse);
      const combine = node.type === "union_type"
        ? (key: keyof TypeFalsiness) => parts.some((part) => part[key])
        : (key: keyof TypeFalsiness) => parts.every((part) => part[key]);
      return { nil: combine("nil"), false: combine("false") };
    }
    case "identifier":
    case "generic_type": {
      const name = node.type === "identifier"
        ? node.text
        : node.namedChildren[0]?.text ?? "";
      if (generics.has(name)) return MAY_BE_ANYTHING;
      const alias = aliases.get(name);
      // Unresolved named types are usually imported object types
      return alias ? recurse(alias) : ALWAYS_TRUTHY;
    }
    default:
      return ALWAYS_TRUTHY;
  }
}

function functionParameterFalsiness(
  fn: FunctionInfo,
  aliases: Map<string, SyntaxNode>,
): Map<string, TypeFalsiness> {
  const result = new Map<string, TypeFalsiness>();
  const generics = new Set(
    fn.node.namedChildren
      .filter((child) => child.type === "generic_type_list")
      .flatMap((list) => list.namedChildren.map((child) => child.text)),
  );
  const parameters = fn.node.childForFieldName("parameters");

  for (const parameter of parameters?.namedChildren ?? []) {
    if (parameter.type !== "parameter") continue;
    const [name, annotation] = parameter.namedChildren;
    if (name?.type !== "identifier" || !annotation) continue;
    result.set(name.text, typeFalsiness(annotation, aliases, generics));
  }

  return result;
}

function impossibleNilGuardReturn(
  node: SyntaxNode,
  fn: FunctionInfo,
  parameterTypes: Map<string, TypeFalsiness>,
): boolean {
  let current = node.parent;

  while (current && current !== fn.node) {
    if (current.type === "if_statement") {
      const header = (current.text.split(/\bthen\b/s, 1)[0] ?? "").trim();

      const negated = header.match(/\bif\s+not\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/);
      const nilCheck =
        header.match(/\bif\s+([A-Za-z_][A-Za-z0-9_]*)\s*==\s*nil\s*$/) ??
        header.match(/\bif\s+nil\s*==\s*([A-Za-z_][A-Za-z0-9_]*)\s*$/);
      const type = parameterTypes.get((negated ?? nilCheck)?.[1] ?? "");

      if (!type) return false;
      return negated ? !type.nil && !type.false : !type.nil;
    }

    current = current.parent;
  }

  return false;
}

function reachableReturnsBefore(
  call: SyntaxNode,
  fn: FunctionInfo,
  context: RuleContext,
  cache: Map<number, SyntaxNode[]>,
  typeAliases: Map<string, SyntaxNode>,
): SyntaxNode[] {
  if (!fn.body) return [];

  const key = nodeKey(fn.node);
  let returns = cache.get(key);

  if (!returns) {
    const parameterTypes = functionParameterFalsiness(fn, typeAliases);

    returns = [...context.walk(fn.body)].filter(
      (node) =>
        node.type === "return_statement" &&
        !isNestedInsideFunction(node, fn.node) &&
        !impossibleNilGuardReturn(node, fn, parameterTypes),
    );

    cache.set(key, returns);
  }

  return returns.filter((node) => {
    if (node.endIndex > call.startIndex) return false;

    // Returns from sibling branches cannot precede this hook on the same execution path
    return !findAncestorBetween(node, fn.node, (ancestor) => {
      if (ancestor.type !== "if_statement") return false;
      const returnBranch = branchContaining(ancestor, node);
      const callBranch = branchContaining(ancestor, call);
      return Boolean(returnBranch && callBranch && returnBranch.id !== callBranch.id);
    });
  });
}

function returnIsControlledByStableTopologyMode(
  node: SyntaxNode,
  fn: FunctionInfo,
  summary: ConditionalHookModeSummary | null,
  context: RuleContext,
  moduleInvariants: Set<string>,
): boolean {
  let current = node.parent;
  let sawStableGuard = false;

  while (current && current !== fn.node) {
    if (["for_statement", "while_statement", "repeat_statement"].includes(current.type))
      return false;

    if (current.type === "if_statement" || current.type === "if_expression") {
      if (summary && controlledParameterIndex(current, fn, summary, node) !== null)
        sawStableGuard = true;
      else if (
        conditionIsProvablyInvariant(current, fn, context, moduleInvariants, node)
      )
        sawStableGuard = true;
      else return false;
    }

    current = current.parent;
  }

  return sawStableGuard;
}

function conditionalFixPreview(kind: string, hookName: string): FixPreview {
  if (kind === "short-circuit expression") {
    return {
      kind: "pattern",
      before: `local result = enabled and renderChild(${hookName}())`,
      after: `local value = ${hookName}()\nlocal result = enabled and renderChild(value)`,
      note: "Call the hook before the short-circuit expression, then branch on its result",
    };
  }

  if (hookName === "React.useEffect" && kind === "if statement") {
    return {
      kind: "pattern",
      before: `if enabled then\n\tReact.useEffect(function()\n\t\tperformWork()\n\tend, {})\nend`,
      after: `React.useEffect(function()\n\tif enabled then\n\t\tperformWork()\n\tend\nend, { enabled })`,
      note: "Call the hook every render and put the condition inside its callback.",
    };
  }

  if (kind === "for statement") {
    return {
      kind: "pattern",
      before: `for _, item in items do\n\tlocal value = ${hookName}(item)\nend`,
      after: `local function Item(props)\n\tlocal value = ${hookName}(props.item)\n\treturn renderItem(value)\nend\n\nfor _, item in items do\n\tchildren[item.id] = React.createElement(Item, {\n\t\titem = item,\n\t})\nend`,
      note: "When collection size can change, move the hook into a child component so each component instance owns a fixed hook sequence.",
    };
  }

  if (kind === "while statement" || kind === "repeat statement") {
    return {
      kind: "pattern",
      before: `while condition do\n\tlocal value = ${hookName}()\nend`,
      after: `local value = ${hookName}()\n\nwhile condition do\n\t-- use value without creating another hook call\nend`,
      note: "Hook count must not depend on how many times a runtime loop executes.",
    };
  }

  return {
    kind: "pattern",
    before: `if enabled then\n\tlocal value = ${hookName}()\nend`,
    after: `local value = ${hookName}()\n\nif enabled then\n\t-- use value here\nend`,
    note: "Keep the hook call unconditional, then branch on its result.",
  };
}

function earlyReturnFixPreview(hookName: string): FixPreview {
  return {
    kind: "pattern",
    before: `if not ready then\n\treturn nil\nend\n\nlocal value = ${hookName}()`,
    after: `local value = ${hookName}()\n\nif not ready then\n\treturn nil\nend`,
    note: "Call hooks before any reachable early return so every render executes the same hook sequence.",
  };
}

function callbackFunctions(context: RuleContext): Set<number> {
  const callbacks = new Set<number>();
  const addCallback = (expression: SyntaxNode) => {
    const fn = resolveLocalFunction(context, expression);
    if (fn) callbacks.add(fn.node.id);
  };

  for (const call of context.findCalls()) {
    const path = reactApiPath(context, call);
    const args = context.callArguments(call);
    for (const [index, argument] of args.entries()) {
      if (
        index === 0 &&
        ["React.memo", "React.forwardRef", "React.createElement"].includes(
          path ?? "",
        )
      )
        continue;
      if (
        path?.startsWith("React.use") ||
        path === "React.memo" ||
        unwrapExpression(argument).type === "function_definition"
      )
        addCallback(argument);
    }

    // Custom component props may carry component types rather than callbacks
    if (
      path !== "React.createElement" ||
      args[0]?.type !== "string" ||
      args[1]?.type !== "table_constructor"
    )
      continue;
    for (const field of args[1].namedChildren) {
      if (field.type !== "field") continue;
      const value = field.namedChildren.at(-1);
      if (value) addCallback(value);
    }
  }
  return callbacks;
}

function protectedCallOf(context: RuleContext, fnNode: SyntaxNode): string | null {
  let call = fnNode.parent;
  while (call && call.type !== "function_call") call = call.parent;
  if (!call) return null;

  const path = context.getCallPath(call);
  if (path !== "pcall" && path !== "xpcall") return null;
  if (!context.callArguments(call).some((argument) => unwrapExpression(argument).id === fnNode.id)) return null;

  const owner = context.nearestFunction(call);
  return owner && (owner.isComponent || owner.isHook) ? path : null;
}

function enclosingComponentOrHook(fn: FunctionInfo, context: RuleContext): FunctionInfo | null {
  for (let outer = context.nearestFunction(fn.node); outer; outer = context.nearestFunction(outer.node)) {
    if (outer.isComponent || outer.isHook) return outer;
  }

  return null;
}

function callbackReceiver(context: RuleContext, fnNode: SyntaxNode): string | null {
  const call = fnNode.parent?.type === "arguments" ? fnNode.parent.parent : null;
  if (call?.type !== "function_call") return null;

  const rawPath = context.getCallPath(call);
  return reactApiPath(context, call) ?? (rawPath ? context.resolveCallPath(rawPath) : null);
}

function nestedCallbackDiagnostic(
  context: RuleContext,
  call: SyntaxNode,
  path: string,
  fn: FunctionInfo,
  owner: FunctionInfo,
): DiagnosticInput {
  const ownerKind = owner.isHook ? "custom hook" : "component";
  const receiver = callbackReceiver(context, fn.node);
  const where = receiver ? `a callback passed to ${receiver}` : "a nested function";

  return {
    node: callNameNode(call),
    message: `Hook ${path} is called inside ${where}, not at the top level of the ${ownerKind}`,
    summary: `${path} is called inside ${where}`,
    help: `Call the hook at the top level of the ${ownerKind} and use its result inside the callback`,
    fixPreview: {
      kind: "pattern",
      before: `local items = React.useMemo(function()\n\tlocal value = ${path}()\n\treturn build(value)\nend, {})`,
      after: `local value = ${path}()\nlocal items = React.useMemo(function()\n\treturn build(value)\nend, { value })`,
      note: "React only tracks hooks called while the component or hook itself runs",
    },
  };
}

export const rulesOfHooks: RuleDefinition = {
  id: "react-luau/rules-of-hooks",
  category: "Hooks",
  severity: "error",

  description:
    "Hooks must run in the same order on every render of a React component or custom hook.",

  guidance: {
    summary: "Hook calls must stay in the same order between renders.",
    help: "Call hooks at the top level of a component or custom hook, before conditional returns.",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    if (!context.model.isReactFile) return diagnostics;

    const staticImports = staticIterationImports(context);
    const stableShapes = stableShapeVariablesByFunction(context);
    const moduleTables = staticModuleTables(context);
    const moduleInvariants = moduleInvariantVariables(context);
    const modeImports = conditionalHookModeImports(context);
    const hookImports = hookModuleImports(context);
    const currentModeSummary = currentConditionalHookMode(context);
    const callbacks = callbackFunctions(context);
    const reachableReturns = new Map<number, SyntaxNode[]>();
    const typeAliases = localTypeAliases(context);
    const isHookCall = (rawPath: string, call: SyntaxNode): boolean => {
      if (hookImports.ignored.has(rawPath)) return false;
      if (isHookPath(context.resolveCallPath(rawPath))) return true;

      const fn = context.nearestFunction(call);
      return (
        hookImports.capitalized.has(rawPath) &&
        (!fn || moduleNameIsUnshadowed(rawPath, call, fn, context))
      );
    };
    const isHookFreeHelperCall = hookFreeLocalHelpers(context, isHookCall);
    // One control-flow construct can affect every hook around it, so it gets a single diagnostic
    const byCause = new Map<string, { diagnostic: DiagnosticInput; calls: SyntaxNode[]; message: (hooks: string, plural: boolean) => string }>();
    const reportCause = (cause: SyntaxNode, call: SyntaxNode, message: (hooks: string, plural: boolean) => string, diagnostic: Omit<DiagnosticInput, "node" | "message">): void => {
      const key = `${cause.id}:${context.nearestFunction(call)?.node.id}`;
      const existing = byCause.get(key);
      if (existing) {
        existing.calls.push(call);
        return;
      }
      const reported: DiagnosticInput = { ...diagnostic, node: callNameNode(call), message: "" };
      byCause.set(key, { diagnostic: reported, calls: [call], message });
      diagnostics.push(reported);
    };
    const isModeHook = (rawPath: string) =>
      modeImports.has(rawPath) || currentModeSummary?.name === rawPath;

    for (const call of context.findCalls()) {
      const rawPath = context.getCallPath(call);

      if (!rawPath) continue;

      if (!isHookCall(rawPath, call) || isHookFreeHelperCall(call)) continue;

      const path = context.resolveCallPath(rawPath);

      const fn = context.nearestFunction(call);

      if (
        !fn ||
        (!fn.isComponent && !fn.isHook) ||
        callbacks.has(fn.node.id)
      ) {
        // Whoever receives an anonymous callback decides where it runs, as renderHook
        // does, so it only breaks the rules when a component or hook encloses it
        const owner = fn && enclosingComponentOrHook(fn, context);
        if (fn && fn.node.parent?.type === "arguments" && !owner) continue;

        const protectedCall = fn && protectedCallOf(context, fn.node);

        if (protectedCall) {
          diagnostics.push({
            node: callNameNode(call),
            message: `Hook ${path} is called inside a ${protectedCall} callback, so an error can skip it on some renders`,
            help: `Call the hook at the top level and wrap only the code that can fail in ${protectedCall}`,
          });

          continue;
        }

        if (fn && owner) {
          diagnostics.push(nestedCallbackDiagnostic(context, call, path, fn, owner));
          continue;
        }

        diagnostics.push({
          node: callNameNode(call),
          message: `Hook ${path} is called outside a React component or custom hook`,
          help: "Move the hook into a component or a custom hook whose name starts with use",

          fixPreview: {
            kind: "pattern",
            before: `local value = ${path}()\n\nlocal function helper()\n\treturn value\nend`,
            after: `local function useHelper()\n\tlocal value = ${path}()\n\treturn value\nend`,
            note: "Hooks need a React-owned component or custom-hook call stack",
          },
        });

        continue;
      }

      const importedMode = modeImports.get(rawPath);

      if (importedMode) {
        const args = context.callArguments(call);

        const unstableControls = importedMode.parameterIndexes.flatMap(
          (index) =>
            controlledAccessPaths(importedMode, index)
              .map((accessPath) => {
                const argument = args[index];
                const value = tableFieldValue(argument, accessPath);

                const stability =
                  accessPath !== ""
                    ? argument?.type === "table_constructor"
                      ? value
                        ? modeValueStability(
                            value,
                            fn,
                            context,
                            moduleInvariants,
                          )
                        : "stable"
                      : "unknown"
                    : modeValueStability(
                        argument,
                        fn,
                        context,
                        moduleInvariants,
                      );

                return { index, accessPath, argument, value, stability };
              })
              .filter((control) => control.stability === "unstable"),
        );

        if (unstableControls.length > 0) {
          const first = unstableControls[0];
          const firstIndex = first.index;
          const argument = first.argument;

          const parameterOffset =
            importedMode.parameterIndexes.indexOf(firstIndex);

          const baseParameterName =
            importedMode.parameterNames[parameterOffset] ??
            `argument ${firstIndex + 1}`;

          const parameterName = first.accessPath
            ? `${baseParameterName}.${first.accessPath}`
            : baseParameterName;

          const argumentText =
            first.value?.sourceText.trim() || argument?.sourceText.trim() || "<omitted>";

          diagnostics.push({
            node: first.value ?? argument ?? callNameNode(call),

            highlights: unstableControls
              .map((control) => control.value ?? control.argument)
              .filter((node): node is SyntaxNode => Boolean(node)),

            message: `Hook ${rawPath} receives hook-topology mode ${parameterName} from ${argumentText}, which is updated between renders and can make the custom hook execute a different hook sequence.`,
            help: `Keep ${parameterName} stable for this hook instance, or refactor ${rawPath} so it always calls the same hooks regardless of that mode.`,
            fixPreview: dynamicHookModeFixPreview(rawPath, argumentText),
          });
        }
      }

      const controlFlow = findAncestorBetween(call, fn.node, (node) => {
        if (!conditionallyContains(node, call)) return false;

        if (
          currentModeSummary &&
          controlledParameterIndex(node, fn, currentModeSummary, call) !== null
        )
          return false;

        if (
          conditionIsProvablyInvariant(
            node,
            fn,
            context,
            moduleInvariants,
            call,
          )
        )
          return false;

        if (ifBranchesHaveEquivalentHookTopology(node, fn, context, isModeHook))
          return false;

        if (
          node.type === "for_statement" &&
          loopIterationIsProvablyStable(
            node,
            staticImports,
            fn,
            stableShapes,
            moduleTables,
            context,
            moduleInvariants,
          )
        )
          return false;

        return true;
      });

      if (controlFlow) {
        const kind = controlFlow.type === "binary_expression"
          ? "short-circuit expression"
          : controlFlow.type.replaceAll("_", " ");

        const loopLike =
          controlFlow.type === "for_statement" ||
          controlFlow.type === "while_statement" ||
          controlFlow.type === "repeat_statement";

        reportCause(controlFlow, call, (hooks, plural) => loopLike
          ? `Hook ${hooks} ${plural ? "are" : "is"} called inside ${kind} whose size or iteration order may change between renders. If that happens, React will see a different hook sequence`
          : `Hook ${hooks} ${plural ? "are" : "is"} called inside ${kind}, so ${plural ? "the hooks" : "the hook"} may be skipped on some renders`, {

          summary: loopLike
            ? `${path} may run a different number of times between renders`
            : `${path} may be skipped on some renders`,

          explanation: loopLike
            ? `This ${kind} may change how many times ${path} is called`
            : `This ${kind} can skip ${path} on some renders`,

          help: loopLike
            ? "Keep hook count independent of runtime collection size or loop iterations. A common fix is to render a child component per item and call the hook inside that child"
            : "Call the hook unconditionally at the top level, then branch on the returned value",

          fixPreview: conditionalFixPreview(kind, path),
        });

        continue;
      }

      const earlierReturns = reachableReturnsBefore(
        call,
        fn,
        context,
        reachableReturns,
        typeAliases,
      );

      const skippingReturn = earlierReturns.find((node) =>
        !returnIsControlledByStableTopologyMode(
          node,
          fn,
          currentModeSummary,
          context,
          moduleInvariants,
        ),
      );

      if (skippingReturn) {
        reportCause(skippingReturn, call, (hooks) => `Hook ${hooks} may run after an earlier reachable return, so some renders can execute fewer hooks`, {
          help: "Move the hook before reachable early returns so hook order cannot change between renders",
          fixPreview: earlyReturnFixPreview(path),
        });
      }
    }

    for (const { diagnostic, calls, message } of byCause.values()) {
      const [first, ...later] = calls;
      const path = context.resolveCallPath(context.getCallPath(first) ?? "");
      const plural = later.length > 0;
      diagnostic.message = message(plural ? `${path} and ${later.length} more` : path, plural);
      if (plural) {
        diagnostic.editorRanges = calls.map((call) => ({
          node: callNameNode(call),
          summary: diagnostic.summary?.replace(path, context.resolveCallPath(context.getCallPath(call) ?? "")),
        }));
      }
    }

    return diagnostics;
  },
};
