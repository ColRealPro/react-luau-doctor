import type { SyntaxNode } from "../syntax";
import type { FixPreview, DiagnosticInput, FunctionInfo, HookValue, HookValueIdentity, RuleContext, RuleDefinition } from "../types";
import { calledHookSummary, forwardedParameters } from "../ast/hook-returns";
import { isRenderCreatedBinding } from "../ast/value-identity";
import { nodeKey, normalizeExpressionText, rootIdentifier, sameNode, variableListTargets } from "../ast/walk";
import { mutableDependencyBase } from "../roblox-semantics";
import { instancePaths } from "./instance-props";
import { callNameNode, declarationNames, dependencyExpressions, tableStartNode } from "./helpers";
import { HOOK_ARGUMENTS, resolveDependencyTable } from "./dependency-tables";
import { resolveLocalFunction, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { isLocallyBoundOccurrence, isPropertyName, runtimeDescendants } from "../ast/captures";

const GLOBALS = new Set([
  "game", "workspace", "script", "shared", "Enum", "Instance", "task", "coroutine", "debug", "os", "utf8", "buffer", "bit32",
  "math", "string", "table", "pairs", "ipairs", "next", "pcall", "xpcall", "print", "warn", "error", "assert", "type", "typeof",
  "tonumber", "tostring", "select", "unpack", "rawget", "rawset", "rawequal", "setmetatable", "getmetatable", "Vector2", "Vector3", "UDim",
  "UDim2", "CFrame", "Color3", "BrickColor", "Rect", "Region3", "Ray", "TweenInfo", "NumberRange", "NumberSequence", "ColorSequence",
  "DateTime", "Random", "Axes", "Faces", "PhysicalProperties", "RaycastParams", "OverlapParams", "DockWidgetPluginGuiInfo",
]);

function* descendants(node: SyntaxNode): Iterable<SyntaxNode> {
  yield node;
  for (const child of node.namedChildren) yield* descendants(child);
}

function outermostDotPath(node: SyntaxNode): boolean {
  const parent = node.parent;
  return !(parent?.type === "dot_index_expression" && sameNode(parent.namedChildren[0], node));
}

function rootIdentifierNode(node: SyntaxNode, root: string): SyntaxNode | null {
  for (const candidate of descendants(node)) {
    if (candidate.type !== "identifier" || candidate.text !== root) continue;
    if (isPropertyName(candidate)) continue;
    return candidate;
  }
  return null;
}

// A chain's value past its first call is that call's result, so the capture is what gets called
function pathBeforeFirstCall(node: SyntaxNode): SyntaxNode {
  let result = node;
  let current: SyntaxNode | undefined = node;

  while (current) {
    if (current.type === "function_call") {
      const name = callNameNode(current);
      result = name.type === "method_index_expression" ? name.namedChildren[0] ?? name : name;
      current = result;
    } else if (current.type === "dot_index_expression" || current.type === "bracket_index_expression") {
      current = current.namedChildren[0];
    } else {
      break;
    }
  }

  return result;
}

function normalizeCapturedPath(
  path: string,
  stableVariables: Set<string>,
  externallyMutableRoots: Set<string>,
): string | null {
  const normalized = normalizeExpressionText(path);
  const root = rootIdentifier(normalized);
  if (!root) return normalized;

  const mutableBase = mutableDependencyBase(normalized, externallyMutableRoots);
  if (mutableBase === "") return null;
  if (mutableBase) {
    const baseRoot = rootIdentifier(mutableBase);
    if (baseRoot && stableVariables.has(baseRoot)) return null;
    return mutableBase;
  }

  return normalized;
}

function isWritten(node: SyntaxNode): boolean {
  return node.parent?.type === "variable_list" && node.parent.parent?.type === "assignment_statement" && node.namedChildren[1]?.text !== "current";
}

function capturedDependencyPaths(
  callback: SyntaxNode,
  available: Set<string>,
  stableVariables: Set<string>,
  externallyMutableRoots: Set<string>,
  context: RuleContext,
): Set<string> {
  const captured = new Set<string>();
  const owner = context.nearestFunction(callback);

  const isRenderBinding = (identifier: SyntaxNode): boolean => {
    const resolved = resolveLocalValue(context, identifier);

    return !resolved || context.nearestFunction(resolved.value) === owner;
  };

  for (const node of runtimeDescendants(callback)) {
    // Only a local built from the owner's own varargs can carry them into a callback
    if (node.type === "vararg_expression") {
      if (context.nearestFunction(node) === owner) captured.add("...");
      continue;
    }

    if (node.type === "dot_index_expression" && outermostDotPath(node)) {
      const root = rootIdentifier(node.text);
      if (!root || !available.has(root) || GLOBALS.has(root) || stableVariables.has(root)) continue;
      const rootNode = rootIdentifierNode(node, root);
      if (!rootNode || isLocallyBoundOccurrence(rootNode, callback, root)) continue;
      if (!isRenderBinding(rootNode)) continue;
      // Writing `gui.Enabled` reads `gui`, not the property
      const path = pathBeforeFirstCall(node);
      const written = path.id === node.id && isWritten(node);
      const read = written ? node.namedChildren[0]! : path;
      if (written && read.text === owner?.parameters[0]) continue;
      const capture = normalizeCapturedPath(read.text, stableVariables, externallyMutableRoots);
      if (capture) captured.add(capture);
      continue;
    }

    if (node.type !== "identifier" || isPropertyName(node)) continue;
    const parent = node.parent;
    if (parent?.type === "dot_index_expression" && sameNode(parent.namedChildren[0], node)) continue;
    const name = node.text;
    if (!available.has(name) || GLOBALS.has(name) || stableVariables.has(name)) continue;
    if (isLocallyBoundOccurrence(node, callback, name)) continue;
    if (!isRenderBinding(node)) continue;
    captured.add(name);
  }

  return captured;
}

// Without a dependency table, useCallback hands back the function from the current render
function undepsCallback(value: SyntaxNode, context: RuleContext): SyntaxNode | null {
  if (value.type !== "function_call") return null;
  if (context.resolveCallPath(context.getCallPath(value) ?? "") !== "React.useCallback") return null;
  const args = context.callArguments(value);
  return args.length === 1 && args[0].type === "function_definition" ? args[0] : null;
}

function localFunctionNode(owner: FunctionInfo, name: string, context: RuleContext): SyntaxNode | null {
  if (!owner.body) return null;
  for (const statement of owner.body.namedChildren) {
    if (statement.type === "function_declaration" && statement.childForFieldName("name")?.text === name) return statement;
    if (statement.type !== "variable_declaration") continue;
    const index = declarationNames(statement).indexOf(name);
    const value = index >= 0 ? declarationExpressions(statement)[index] : undefined;
    if (value?.type === "function_definition") return value;
    const callback = value && undepsCallback(value, context);
    if (callback) return callback;
  }
  return null;
}

/** Each capture, with the local the callback read it through when that is not the capture itself */
type Captures = Map<string, string | undefined>;

function addOrigin(result: Captures, capture: string, origin: string | undefined): void {
  if (!result.has(capture) || (result.get(capture) !== undefined && origin === undefined)) result.set(capture, origin);
}

function expandLocalFunctionCaptures(
  captured: Set<string>,
  owner: FunctionInfo,
  available: Set<string>,
  stableVariables: Set<string>,
  externallyMutableRoots: Set<string>,
  dependencies: Set<string>,
  context: RuleContext,
): Captures {
  const result: Captures = new Map();
  const visiting = new Set<string>();

  const addCapture = (capture: string, origin: string | undefined): void => {
    // A listed helper is a new function on each render, so the hook already runs again with it
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(capture) || dependencies.has(capture)) {
      addOrigin(result, capture, origin);
      return;
    }
    const fn = localFunctionNode(owner, capture, context);
    if (visiting.has(capture)) return;
    if (!fn) {
      addOrigin(result, capture, origin);
      return;
    }

    visiting.add(capture);
    const inner = capturedDependencyPaths(fn, available, stableVariables, externallyMutableRoots, context);
    for (const dependency of inner) addCapture(dependency, origin ?? capture);
    visiting.delete(capture);
  };

  for (const capture of captured) addCapture(capture, undefined);
  return result;
}

function dependencyCoveragePath(node: SyntaxNode): string {
  if (node.type === "cast_expression" || node.type === "type_cast_expression" || node.type === "parenthesized_expression") {
    const expression = node.namedChildren[0];
    if (expression) return dependencyCoveragePath(expression);
  }

  if (node.type === "binary_expression") {
    const left = node.childForFieldName("left") ?? node.namedChildren[0];
    const right = node.childForFieldName("right") ?? node.namedChildren[1];
    const isOr = node.children.some((child) => child.type === "or");
    if (isOr && left && right?.type === "false") return dependencyCoveragePath(left);
  }

  return normalizeExpressionText(node.text);
}

function isPathExpression(node: SyntaxNode): boolean {
  if (node.type === "identifier") return true;
  if (node.type !== "dot_index_expression" && node.type !== "bracket_index_expression") return false;
  const object = node.namedChildren[0];
  return Boolean(object && isPathExpression(object));
}

// `props.items == nil` or `item and item.key` keys the hook on the values it reads, while
// `value or fallback` can stay the same when value changes
function expressionReads(node: SyntaxNode): string[] {
  const expression = unwrapExpression(node);
  // Joining a list into a string keys the hook on what the list holds
  if (expression.type === "function_call" && callNameNode(expression).text === "table.concat") {
    const list = expression.childForFieldName("arguments")?.namedChildren[0];
    return list ? [normalizeExpressionText(unwrapExpression(list).text)] : [];
  }
  if (isPathExpression(expression) || expression.type === "function_call") return [];
  if (expression.type === "binary_expression" && expression.children.some((child) => child.type === "or")) return [];

  const reads: string[] = [];
  const visit = (candidate: SyntaxNode): void => {
    if (candidate.type === "function_definition") return;
    if (candidate.type === "dot_index_expression" || candidate.type === "bracket_index_expression") {
      if (isPathExpression(candidate)) {
        reads.push(normalizeExpressionText(candidate.text));
        return;
      }
    } else if (candidate.type === "identifier" && !isPropertyName(candidate)) {
      reads.push(candidate.text);
      return;
    }
    for (const child of candidate.namedChildren) visit(child);
  };
  visit(expression);
  return reads;
}

function dependencyPaths(node: SyntaxNode): Set<string> {
  return new Set(dependencyExpressions(node).flatMap((expression) => [
    dependencyCoveragePath(expression),
    ...expressionReads(expression),
  ]));
}

function transparentAliasPath(node: SyntaxNode): string | null {
  if (node.type === "cast_expression" || node.type === "type_cast_expression" || node.type === "parenthesized_expression") {
    const expression = node.namedChildren[0];
    return expression ? transparentAliasPath(expression) : null;
  }

  if (node.type !== "identifier" && node.type !== "dot_index_expression") return null;
  return normalizeExpressionText(node.text);
}

function immutableTransparentAliases(owner: FunctionInfo, context: RuleContext): Map<string, string> {
  const aliases = new Map<string, string>();
  if (!owner.body) return aliases;
  const mutated = mutatedOwnerLocals(owner, context);

  for (const statement of owner.body.namedChildren) {
    if (statement.type !== "variable_declaration") continue;
    const names = declarationNames(statement);
    const expressions = declarationExpressions(statement);

    for (let index = 0; index < names.length; index += 1) {
      const name = names[index];
      const expression = expressions[index];
      if (!expression || mutated.has(name)) continue;
      const source = transparentAliasPath(expression);
      if (!source || source === name) continue;
      const sourceRoot = rootIdentifier(source);
      if (!sourceRoot || mutated.has(sourceRoot)) continue;
      aliases.set(name, source);
    }
  }

  return aliases;
}

function resolveAliasPath(path: string, aliases: Map<string, string>): string {
  let current = path;
  const visiting = new Set<string>();

  while (true) {
    const root = rootIdentifier(current);
    if (!root || visiting.has(root)) return current;
    const source = aliases.get(root);
    if (!source) return current;
    visiting.add(root);
    current = `${source}${current.slice(root.length)}`;
  }
}

function dependencyPathsWithAliases(
  node: SyntaxNode,
  aliases: Map<string, string>,
): Set<string> {
  const dependencies = dependencyPaths(node);
  for (const dependency of [...dependencies]) {
    const resolved = resolveAliasPath(dependency, aliases);
    if (resolved !== dependency) dependencies.add(resolved);
  }
  return dependencies;
}

const PURE_DERIVED_CALL = /^(?:math\.(?!random(?:seed)?$)[A-Za-z_][A-Za-z0-9_]*|string\.[A-Za-z_][A-Za-z0-9_]*|table\.(?:find|concat|clone|create|isfrozen|pack)|(?:Color3|Vector2|Vector3|UDim|UDim2|CFrame|BrickColor|Rect|NumberRange|NumberSequence|ColorSequence|TweenInfo|Font|Ray|Region3|PhysicalProperties)\.[A-Za-z_][A-Za-z0-9_]*|[^:]+:(?:ToHSV|Lerp|Dot|Cross|FuzzyEq|Inverse|ToObjectSpace|ToWorldSpace))$/;

const PLAIN_VALUE_CALL = /^(?:tostring|tonumber|type|typeof)$/;

/** Engine and library calls that only compute a value from their arguments */
export function isPureCallPath(path: string): boolean {
  return PURE_DERIVED_CALL.test(path);
}

function isPureDerivedExpression(node: SyntaxNode, context: RuleContext): boolean {
  for (const candidate of context.walk(node)) {
    if (candidate !== node && (candidate.type === "function_definition" || candidate.type === "function_declaration")) return false;
    if (candidate.type !== "function_call") continue;
    const rawPath = context.getCallPath(candidate);
    if (!rawPath) return false;
    const path = normalizeExpressionText(context.resolveCallPath(rawPath));
    if (!PURE_DERIVED_CALL.test(path)) return false;
  }
  return true;
}

function mutatedOwnerLocals(owner: FunctionInfo, context: RuleContext): Set<string> {
  const mutated = new Set<string>();
  if (!owner.body) return mutated;

  for (const node of context.walk(owner.body)) {
    if (node.type !== "assignment_statement" && node.type !== "update_statement") continue;
    if (node.parent?.type === "variable_declaration") continue;
    const variables = node.namedChildren.find((child) => child.type === "variable_list");
    if (!variables) continue;
    for (const variable of variables.namedChildren) {
      const root = rootIdentifier(normalizeExpressionText(variable.text));
      if (root) mutated.add(root);
    }
  }

  return mutated;
}

function derivedLocalDependencies(
  owner: FunctionInfo,
  available: Set<string>,
  stableVariables: Set<string>,
  externallyMutableRoots: Set<string>,
  context: RuleContext,
): Map<string, Set<string>> {
  const derived = new Map<string, Set<string>>();
  if (!owner.body) return derived;
  const mutated = mutatedOwnerLocals(owner, context);

  for (const statement of owner.body.namedChildren) {
    if (statement.type !== "variable_declaration") continue;
    const names = declarationNames(statement);
    const expressions = declarationExpressions(statement);
    if (names.length === 0 || expressions.length === 0) continue;

    for (let index = 0; index < names.length; index += 1) {
      const name = names[index];
      const expression = expressions[index] ?? expressions[0];
      if (!expression || mutated.has(name) || !isPureDerivedExpression(expression, context)) continue;
      derived.set(name, capturedDependencyPaths(expression, available, stableVariables, externallyMutableRoots, context));
    }
  }

  return derived;
}

function expandDerivedLocalCaptures(
  captured: Captures,
  derived: Map<string, Set<string>>,
  dependencies: Set<string>,
): Captures {
  const result: Captures = new Map();
  const visiting = new Set<string>();

  const addCapture = (capture: string, origin: string | undefined): void => {
    if (dependencySatisfies(capture, dependencies)) {
      addOrigin(result, capture, origin);
      return;
    }
    const root = rootIdentifier(capture);
    if (!root || !derived.has(root)) {
      addOrigin(result, capture, origin);
      return;
    }
    if (visiting.has(root)) return;

    // Varargs have no name to list, so the local built from them is what is missing
    const sources = derived.get(root) ?? new Set<string>();
    if (sources.has("...") && !dependencies.has("...")) {
      addOrigin(result, capture, origin);
      return;
    }

    visiting.add(root);
    for (const dependency of sources) addCapture(dependency, origin ?? root);
    visiting.delete(root);
  };

  for (const [capture, origin] of captured) addCapture(capture, origin);
  return result;
}

// `forwarded` names the arguments a hook unpacks for its callers, whose own lists are checked where it is called
function hasDynamicUnpackDependencies(node: SyntaxNode, context: RuleContext, forwarded = new Set<string>()): boolean {
  for (const dependency of dependencyExpressions(node)) {
    for (const candidate of context.walk(dependency)) {
      if (candidate.type !== "function_call") continue;
      const rawPath = context.getCallPath(candidate);
      if (!rawPath) continue;
      const path = normalizeExpressionText(context.resolveCallPath(rawPath));
      if (path !== "unpack" && path !== "table.unpack") continue;

      const list = context.callArguments(candidate)[0];
      const value = list && unwrapExpression(list);
      const source = value?.type === "binary_expression" ? value.childForFieldName("left") : value;
      if (!source || source.type !== "identifier" || !forwarded.has(source.text)) return true;
    }
  }
  return false;
}

function memoizedProducerDependencies(owner: FunctionInfo, context: RuleContext): Map<string, Set<string>> {
  const producers = new Map<string, Set<string>>();
  if (!owner.body) return producers;

  for (const statement of owner.body.namedChildren) {
    if (statement.type !== "variable_declaration") continue;
    const names = declarationNames(statement);
    const expressions = declarationExpressions(statement);
    if (names.length === 0 || expressions.length === 0) continue;

    for (let index = 0; index < names.length; index += 1) {
      const name = names[index];
      const expression = expressions[index] ?? expressions[0];
      if (!expression || expression.type !== "function_call") continue;
      const rawPath = context.getCallPath(expression);
      if (!rawPath) continue;
      const path = context.resolveCallPath(rawPath);
      if (path !== "React.useMemo" && path !== "React.useCallback") continue;
      const args = context.callArguments(expression);
      const deps = resolveDependencyTable(context, args[1]);
      if (!deps || hasDynamicUnpackDependencies(deps, context)) continue;
      producers.set(name, dependencyPaths(deps));
    }
  }

  return producers;
}

function isTransitivelyCoveredMemoizedValue(
  dependency: string,
  producers: Map<string, Set<string>>,
  dependencies: Set<string>,
): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dependency)) return false;
  const producerDependencies = producers.get(dependency);
  if (!producerDependencies) return false;
  return [...producerDependencies].every((producerDependency) => dependencySatisfies(producerDependency, dependencies));
}

function dependencySatisfies(captured: string, dependencies: Set<string>): boolean {
  for (const dependency of dependencies) {
    if (captured === dependency) return true;
    if (captured.startsWith(`${dependency}.`) || captured.startsWith(`${dependency}[`)) return true;
  }
  return false;
}

// `helper(props)` with `props.a` listed: the table names what the helper reads, which Doctor cannot see
function membersListedForHelper(
  callback: SyntaxNode,
  capture: string,
  dependencies: Set<string>,
  context: RuleContext,
): boolean {
  if (![...dependencies].some((dependency) => dependency.startsWith(`${capture}.`))) return false;

  const root = rootIdentifier(capture);
  if (!root) return false;

  let passed = false;
  for (const node of runtimeDescendants(callback)) {
    if (node.type !== "identifier" && node.type !== "dot_index_expression") continue;
    if (normalizeExpressionText(node.text) !== capture || !outermostDotPath(node)) continue;
    const rootNode = node.type === "identifier" ? node : rootIdentifierNode(node, root);
    if (!rootNode || isPropertyName(rootNode) || isLocallyBoundOccurrence(rootNode, callback, root)) continue;
    const call = node.parent?.type === "arguments" ? node.parent.parent : null;
    if (call?.type !== "function_call" || !context.callArguments(call).some((argument) => sameNode(argument, node))) return false;
    passed = true;
  }
  return passed;
}

function computesPlainValue(call: SyntaxNode, context: RuleContext): boolean {
  if (call.type !== "function_call") return false;
  const path = context.resolveCallPath(normalizeExpressionText(context.getCallPath(call) ?? ""));
  return PLAIN_VALUE_CALL.test(path) || isPureCallPath(path);
}

// `{ tostring(id) }` covers a callback that only ever reads `tostring(id)`
function readOnlyInListedCalls(callback: SyntaxNode, capture: string, tables: SyntaxNode[], context: RuleContext): boolean {
  const listed = new Set(tables.flatMap((table) => dependencyExpressions(table))
    .map(unwrapExpression)
    .filter((expression) => computesPlainValue(expression, context))
    .map((expression) => normalizeExpressionText(expression.text)));
  const root = listed.size > 0 && rootIdentifier(capture);
  if (!root) return false;

  let read = false;
  for (const node of runtimeDescendants(callback)) {
    if (node.type !== "identifier" && node.type !== "dot_index_expression") continue;
    const path = normalizeExpressionText(node.text);
    if ((path !== capture && !path.startsWith(`${capture}.`)) || !outermostDotPath(node)) continue;
    const rootNode = node.type === "identifier" ? node : rootIdentifierNode(node, root);
    if (!rootNode || isPropertyName(rootNode) || isLocallyBoundOccurrence(rootNode, callback, root)) continue;

    let current = node.parent;
    while (current && current.id !== callback.id && !listed.has(normalizeExpressionText(current.text))) current = current.parent;
    if (!current || current.id === callback.id) return false;
    read = true;
  }
  return read;
}

function minimalMissingDependencies(captured: Iterable<string>, dependencies: Set<string>): string[] {
  const missing = [...captured]
    .filter((name) => !dependencySatisfies(name, dependencies))
    .sort((left, right) => left.length - right.length || left.localeCompare(right));
  const result: string[] = [];
  for (const candidate of missing) {
    if (dependencySatisfies(candidate, new Set(result))) continue;
    result.push(candidate);
  }
  return result.sort();
}

function declarationExpressions(node: SyntaxNode): SyntaxNode[] {
  if (node.type !== "variable_declaration") return [];
  const assignment = node.namedChildren.find((child) => child.type === "assignment_statement");
  const expressionList = assignment?.namedChildren.find((child) => child.type === "expression_list");
  return expressionList?.namedChildren ?? [];
}

function isCustomHookCall(call: SyntaxNode, context: RuleContext): boolean {
  const path = context.resolveCallPath(context.getCallPath(call) ?? "");
  const final = path.split(/[.:]/).at(-1) ?? "";
  return !path.startsWith("React.") && /^use[A-Z0-9_]/.test(final);
}

interface HookResultIdentity {
  identity: HookValueIdentity;
  hook: string;
}

function provenIdentity(value: HookValue | undefined): HookValueIdentity | null {
  return typeof value === "string" ? value : null;
}

function isOnlyCalled(owner: FunctionInfo, name: string, context: RuleContext): boolean {
  if (!owner.body) return false;
  let calls = 0;

  for (const node of context.walk(owner.body)) {
    if (node.type !== "identifier" || node.text !== name || isPropertyName(node)) continue;
    const parent = node.parent;
    if (parent?.type === "function_call" && sameNode(callNameNode(parent), node)) calls += 1;
    else if (parent?.type !== "variable_list" && !isListedDependency(node)) return false;
  }

  return calls > 0;
}

function isListedDependency(node: SyntaxNode): boolean {
  const table = node.parent?.type === "field" ? node.parent.parent : null;
  let current = table?.parent;
  while (current && /cast|parenthesized/.test(current.type)) current = current.parent;
  return table?.type === "table_constructor" && current?.type === "arguments";
}

// Other hook results get no benefit of the doubt: only the hook's own source can prove what they are
function hookResultIdentities(owner: FunctionInfo, context: RuleContext): Map<string, HookResultIdentity> {
  const identities = new Map<string, HookResultIdentity>();
  if (!owner.body) return identities;

  const addResults = (call: SyntaxNode, names: string[]): void => {
    if (call.type !== "function_call" || !isCustomHookCall(call, context)) return;

    const summary = calledHookSummary(call, context);
    const hook = callNameNode(call).text;

    // `local value, animate = useMotion(...)` follows the useState pair when Doctor can't read the hook
    const updater = !summary && names.length === 2 && isOnlyCalled(owner, names[1], context) ? names[1] : null;

    names.forEach((name, index) => {
      const identity = provenIdentity(summary?.positions[index])
        ?? (name === updater ? "stable" : null);
      if (identity) identities.set(name, { identity, hook });
    });

    if (!summary || names.length !== 1) return;

    for (const [field, value] of Object.entries(summary.fields)) {
      const identity = provenIdentity(value);
      if (identity) identities.set(`${names[0]}.${field}`, { identity, hook });
    }
  };

  const mutated = mutatedOwnerLocals(owner, context);
  const unset = new Set<string>();

  for (const statement of owner.body.namedChildren) {
    if (statement.type !== "variable_declaration") continue;

    const names = declarationNames(statement);
    const expressions = declarationExpressions(statement);
    if (expressions.length === 0) for (const name of names) unset.add(name);
    const value = expressions.length === 1 ? unwrapExpression(expressions[0]) : null;
    if (!value) continue;

    if (value.type === "function_call") {
      addResults(value, names);
      continue;
    }

    // `local sounds = { click = useSound(...) }` keeps each hook result under its key
    if (value.type !== "table_constructor" || names.length !== 1 || mutated.has(names[0])) continue;

    for (const entry of value.namedChildren) {
      const key = entry.type === "field" ? entry.childForFieldName("name") : null;
      const field = entry.type === "field" ? entry.childForFieldName("value") : null;
      if (key?.type === "identifier" && field) addResults(unwrapExpression(field), [`${names[0]}.${key.text}`]);
    }
  }

  // `local value, setValue` declared first and assigned from a hook in a branch
  if (unset.size === 0) return identities;
  const assignedElsewhere = new Set<string>();

  for (const node of context.walk(owner.body)) {
    if (node.type !== "assignment_statement" || node.parent?.type === "variable_declaration") continue;
    const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
    const names = targets.map((target) => target.text).filter((name) => unset.has(name));
    if (names.length === 0) continue;

    const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
    const value = values.length === 1 ? unwrapExpression(values[0]) : null;
    const fromHook = value?.type === "function_call" && isCustomHookCall(value, context)
      && context.nearestFunction(node) === owner && targets.every((target) => target.type === "identifier");
    if (!fromHook || !value) {
      for (const name of names) assignedElsewhere.add(name);
      continue;
    }
    addResults(value, targets.map((target) => target.text));
  }

  for (const name of assignedElsewhere) identities.delete(name);
  return identities;
}

// React keeps a state value until its setter runs, so state read without one never changes
function setterlessStateNames(owner: FunctionInfo, context: RuleContext): Set<string> {
  const names = new Set<string>();
  if (!owner.body) return names;
  const mutated = mutatedOwnerLocals(owner, context);

  for (const statement of owner.body.namedChildren) {
    const declared = declarationNames(statement);
    const [value] = declarationExpressions(statement);
    if (declared.length !== 1 || mutated.has(declared[0]) || value?.type !== "function_call") continue;
    if (context.resolveCallPath(context.getCallPath(value) ?? "") === "React.useState") names.add(declared[0]);
  }

  return names;
}

function ordinal(value: number): string {
  return ["first", "second", "third", "fourth", "fifth"][value - 1] ?? `#${value}`;
}

function missingDependencyPreview(depsNode: SyntaxNode, missing: string[]): FixPreview | undefined {
  const table = depsNode.type === "table_constructor" ? depsNode : depsNode.parent;
  const before = table?.sourceText ?? "";
  // Values after a multi-value expression or a comment would not land where they look like they do
  if (table?.type !== "table_constructor" || /\.\.\.|unpack|--/.test(before)) return undefined;

  const listed = before.slice(1, -1).replace(/[\s,;]+$/, "");
  const indent = listed.match(/\n[ \t]*(?=[^\n]*$)/)?.[0];
  const added = missing.join(`,${indent ?? " "}`);
  const closing = indent ? `,${before.slice(before.lastIndexOf("\n")).replace("\r", "")}` : " }";

  return {
    kind: "review",
    before,
    after: listed.trim()
      ? `{${listed},${indent ?? " "}${added}${closing}`
      : `{ ${added} }`,
    note: "If one of these is a function or table made during render, move it inside the callback instead",
  };
}

export const exhaustiveDeps: RuleDefinition = {
  id: "react-luau/exhaustive-deps",
  category: "Hooks",
  severity: "warning",
  description: "React hook dependency tables should include captured reactive render values",

  guidance: {
    explanation: "React uses the dependency table to decide when the hook has to run again. If a value is missing, changing it does nothing, and the hook keeps working with the old value",
    help: "List the props, state and other values the callback uses that can change between renders",
  },

  run(context: RuleContext) {
    const diagnostics: DiagnosticInput[] = [];
    const derivedDependenciesByOwner = new Map<number, Map<string, Set<string>>>();
    const hookResultsByOwner = new Map<number, Map<string, HookResultIdentity>>();
    const memoizedProducersByOwner = new Map<number, Map<string, Set<string>>>();
    const transparentAliasesByOwner = new Map<number, Map<string, string>>();
    const stableVariablesByOwner = new Map<number, Set<string>>();
    const mutableRootsByOwner = new Map<number, Set<string>>();
    const contractsByOwner = new Map<number, { deps: Set<string>; callbacks: Set<string> }>();

    interface Check {
      path: string;
      callback: SyntaxNode;
      tables: SyntaxNode[];
      depsNode: SyntaxNode;
      owner: FunctionInfo;
      missingHelp?: (missing: string[]) => string;
      // A table shared by several callbacks only needs its calls reported once
      listCalls?: boolean;
    }

    const check = ({ path, callback, tables, depsNode, owner, missingHelp, listCalls = true }: Check): void => {
      const ownerKey = nodeKey(owner.node);
      const available = context.model.componentLocals.get(ownerKey) ?? new Set<string>();
      let stableVariables = stableVariablesByOwner.get(ownerKey);
      if (!stableVariables) {
        stableVariables = new Set([
          ...context.model.stableVariablesByFunction.get(ownerKey) ?? [],
          ...setterlessStateNames(owner, context),
        ]);
        stableVariablesByOwner.set(ownerKey, stableVariables);
      }
      let externallyMutableRoots = mutableRootsByOwner.get(ownerKey);
      if (!externallyMutableRoots) {
        externallyMutableRoots = new Set([...context.model.externalMutableVariablesByFunction.get(ownerKey) ?? [], ...instancePaths(context, owner)]);
        mutableRootsByOwner.set(ownerKey, externallyMutableRoots);
      }
      let transparentAliases = transparentAliasesByOwner.get(ownerKey);
      if (!transparentAliases) {
        transparentAliases = immutableTransparentAliases(owner, context);
        transparentAliasesByOwner.set(ownerKey, transparentAliases);
      }
      const dependencies = new Set(tables.flatMap((table) => [...dependencyPathsWithAliases(table, transparentAliases)]));
      const functionExpandedCaptures = expandLocalFunctionCaptures(
        capturedDependencyPaths(callback, available, stableVariables, externallyMutableRoots, context),
        owner,
        available,
        stableVariables,
        externallyMutableRoots,
        dependencies,
        context,
      );
      let derivedDependencies = derivedDependenciesByOwner.get(ownerKey);
      if (!derivedDependencies) {
        derivedDependencies = derivedLocalDependencies(owner, available, stableVariables, externallyMutableRoots, context);
        derivedDependenciesByOwner.set(ownerKey, derivedDependencies);
      }
      const captured = expandDerivedLocalCaptures(
        functionExpandedCaptures,
        derivedDependencies,
        dependencies,
      );
      let contract = contractsByOwner.get(ownerKey);
      if (!contract) {
        const forwarding = owner.isHook ? forwardedParameters(owner, context.model) : undefined;
        contract = {
          deps: new Set(forwarding?.deps.map((index) => owner.parameters[index])),
          callbacks: new Set(forwarding?.callbacks.map((index) => owner.parameters[index])),
        };
        contractsByOwner.set(ownerKey, contract);
      }
      const forwarded = contract.deps;
      const dynamicUnpack = tables.some((table) => hasDynamicUnpackDependencies(table, context, forwarded));
      const unpacksForwarded = forwarded.size > 0 && tables.some((table) => hasDynamicUnpackDependencies(table, context));
      // What a forwarded list guards is up to the hook's callers
      const byContract = (dependency: string): boolean => {
        const root = rootIdentifier(dependency) ?? dependency;
        return unpacksForwarded && (forwarded.has(root) || contract.callbacks.has(root));
      };
      const reportedAsCalls = new Set<string>();

      if (!dynamicUnpack && listCalls) {
        for (const listed of tables.flatMap((table) => dependencyExpressions(table))) {
          const expression = unwrapExpression(listed);
          const called = pathBeforeFirstCall(expression);
          if (called === expression || isRenderCreatedBinding(context, expression, owner)) continue;
          if (/^(?:table\.)?unpack$/.test(normalizeExpressionText(called.text))) continue;

          const calledPath = normalizeExpressionText(called.text);
          const resolvedPath = context.resolveCallPath(calledPath);
          if (PLAIN_VALUE_CALL.test(resolvedPath) || isPureCallPath(resolvedPath)) continue;

          if (expression.type === "function_call" && callNameNode(expression).type !== "method_index_expression") {
            reportedAsCalls.add(resolveAliasPath(calledPath, transparentAliases));
          }

          diagnostics.push({
            node: listed,
            message: `${path} lists the result of ${normalizeExpressionText(expression.text)} as a dependency`,
            explanation: "The call runs on every render. If it returns a new table or function each time, the hook runs on every render too",
            help: `Store the result in a local above the hook and list the local. If you meant the function, list ${calledPath} without calling it`,
          });
        }
      }

      const missing = minimalMissingDependencies(captured.keys(), dependencies)
        .filter((dependency) => !reportedAsCalls.has(dependency) && !byContract(dependency))
        .filter((dependency) => captured.get(dependency) !== undefined
          || !(membersListedForHelper(callback, dependency, dependencies, context) || readOnlyInListedCalls(callback, dependency, tables, context)));
      if (missing.length === 0) return;

      if (dynamicUnpack) {
        diagnostics.push({
          node: depsNode,
          severity: "suggestion",
          message: `${path} builds its dependency table with unpack(...)`,
          help: "Check that unpack(...) covers every value the callback uses",
        });
        return;
      }

      let hookResults = hookResultsByOwner.get(ownerKey);
      if (!hookResults) {
        hookResults = hookResultIdentities(owner, context);
        hookResultsByOwner.set(ownerKey, hookResults);
      }
      const unproven = missing.filter((dependency) => hookResults.get(dependency)?.identity !== "stable");
      let memoizedProducers = memoizedProducersByOwner.get(ownerKey);
      if (!memoizedProducers) {
        memoizedProducers = memoizedProducerDependencies(owner, context);
        memoizedProducersByOwner.set(ownerKey, memoizedProducers);
      }
      const transitivelyCoveredMemoized = unproven.filter((dependency) =>
        isTransitivelyCoveredMemoizedValue(dependency, memoizedProducers, dependencies)
      );
      const uncovered = unproven.filter((dependency) => !transitivelyCoveredMemoized.includes(dependency));
      const reactiveMissing = uncovered.filter((dependency) => hookResults.get(dependency)?.identity !== "fresh");

      const rebuiltByHook = new Map<string, string[]>();
      for (const dependency of uncovered) {
        const result = hookResults.get(dependency);
        if (result?.identity === "fresh") rebuiltByHook.set(result.hook, [...rebuiltByHook.get(result.hook) ?? [], dependency]);
      }

      for (const [hook, rebuilt] of rebuiltByHook) {
        const names = rebuilt.join(", ");
        diagnostics.push({
          node: depsNode,
          message: `${path} is missing ${names}, which ${hook} creates again on every render`,
          help: `Wrap ${rebuilt.length === 1 ? "it" : "them"} in useCallback or useMemo inside ${hook}, then add ${rebuilt.length === 1 ? "it" : "them"} to the dependency table`,
        });
      }

      if (reactiveMissing.length > 0) {
        const named = reactiveMissing.map((dependency) => {
          const origin = captured.get(dependency);
          return origin ? `${dependency} (from ${origin})` : dependency;
        });
        diagnostics.push({
          node: depsNode,
          message: `${path} dependency table is missing ${named.join(", ")}`,
          help: missingHelp?.(reactiveMissing) ?? `Add ${reactiveMissing.join(", ")} to the dependency table`,
          fixPreview: missingDependencyPreview(depsNode, reactiveMissing),
        });
      }

      if (transitivelyCoveredMemoized.length > 0) {
        diagnostics.push({
          node: depsNode,
          severity: "suggestion",
          message: `${path} does not list ${transitivelyCoveredMemoized.join(", ")}`,
          explanation: "This only works because the values it is made from are listed. If someone later changes how it is made, the callback starts using an old copy",
          help: `Add ${transitivelyCoveredMemoized.join(", ")} to the dependency table`,
        });
      }

    };

    for (const call of context.findCalls()) {
      const owner = context.nearestFunction(call);
      if (!owner || (!owner.isComponent && !owner.isHook)) continue;

      const rawPath = context.getCallPath(call);
      if (!rawPath) continue;
      const path = context.resolveCallPath(rawPath);
      const args = context.callArguments(call);
      const shape = HOOK_ARGUMENTS.get(path);

      if (shape) {
        const callbackArgument = args[shape.callbackIndex];
        const callback = callbackArgument?.type === "identifier"
          ? resolveLocalFunction(context, callbackArgument)?.node
          : callbackArgument;
        const depsArgument = args[shape.depsIndex];
        const deps = resolveDependencyTable(context, depsArgument);
        if ((callback?.type !== "function_definition" && callback?.type !== "function_declaration") || !deps || !depsArgument) continue;
        check({ path, callback, tables: [deps], depsNode: tableStartNode(depsArgument), owner });
        continue;
      }

      if (!isCustomHookCall(call, context)) continue;
      const forwarding = calledHookSummary(call, context)?.forwardsDeps;
      if (!forwarding) continue;

      const callbacks = forwarding.callbacks.map((index) => args[index]).filter((arg) => arg?.type === "function_definition");
      if (callbacks.length === 0) continue;

      // The hook lists these arguments for React, so they are this call's dependency table
      const tables: SyntaxNode[] = [];
      let left: number | null = null;
      let unknown = false;

      for (const index of forwarding.deps) {
        const argument = args[index];
        if (!argument || argument.type === "nil") {
          if (forwarding.emptyWhenMissing.includes(index)) left = index;
          else unknown = true;
          continue;
        }
        const table = resolveDependencyTable(context, argument);
        if (table) tables.push(table);
        else unknown = true;
      }

      if (unknown || (tables.length === 0 && left === null)) continue;

      const depsArgument = forwarding.deps.map((index) => args[index]).find((arg) => arg && arg.type !== "nil");
      const depsNode = left === null && depsArgument ? tableStartNode(depsArgument) : callNameNode(call);
      const position = left === null ? null : ordinal(left + 1);
      const missingHelp = position
        ? (missing: string[]) => `Pass { ${missing.join(", ")} } as the ${position} argument of ${rawPath}`
        : undefined;

      callbacks.forEach((callback, index) =>
        check({ path: rawPath, callback, tables, depsNode, owner, missingHelp, listCalls: index === 0 })
      );
    }

    return diagnostics;
  },
};
