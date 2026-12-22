import { normalizeRequireTarget, requireTargetSegments, resolveModuleReference, type RequireOrigin } from "../module-resolution";
import type { SyntaxNode } from "../syntax";
import type { FunctionInfo, ProjectModel, ReactModel, StateBinding } from "../types";
import { loopBindingNames } from "./captures";
import { unwrapExpression } from "./local-values";
import { nodeKey, normalizeExpressionText, parameterBindingNames, sameNode, variableListTargets, walk } from "./walk";

const REACT_HOOKS = new Set([
  "useState",
  "useEffect",
  "useLayoutEffect",
  "useMemo",
  "useCallback",
  "useContext",
  "useReducer",
  "useRef",
  "useImperativeHandle",
  "useBinding",
]);

const REACT_MEMBERS = new Set([...REACT_HOOKS, "createElement", "createContext", "createBinding", "memo", "joinBindings"]);
const INSTANCE_FACTORY_MEMBERS = new Set([
  "Clone",
  "FindFirstAncestor",
  "FindFirstAncestorOfClass",
  "FindFirstAncestorWhichIsA",
  "FindFirstChild",
  "FindFirstChildOfClass",
  "FindFirstChildWhichIsA",
  "GetButton",
  "GetMouse",
  "GetService",
  "WaitForChild",
]);
const STABLE_ENGINE_FACTORY_MEMBERS = new Set(["GetMouse", "GetService"]);

function identifiersFromParameters(node: SyntaxNode | null): string[] {
  return parameterBindingNames(node);
}

function getFunctionName(node: SyntaxNode): string | null {
  if (node.type === "function_declaration") {
    return node.childForFieldName("name")?.text ?? null;
  }

  if (node.type !== "function_definition") return null;
  let owner = node.parent;
  while (owner && owner.type !== "variable_declaration") {
    if (owner.type === "function_definition" || owner.type === "function_declaration") return null;
    owner = owner.parent;
  }
  if (!owner) return null;

  const prefix = owner.text.slice(0, Math.max(0, node.startIndex - owner.startIndex));
  const directMatch = prefix.match(/\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/s);
  if (directMatch) return directMatch[1];

  const wrappedMatch = prefix.match(/\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[A-Za-z_][A-Za-z0-9_.]*\s*\(\s*$/s);
  return wrappedMatch?.[1] ?? null;
}

// A port takes the name of what it ports, such as react-lua or ReactLuau
function packageIdentity(name: string): string {
  return name.replace(/[-_]/g, "").toLowerCase().replace(/(.)luau?$/, "$1");
}

// Only the module itself counts, since a project can keep its own modules in a React folder
function requireTargetIsModule(target: string, moduleName: string): boolean {
  const segments = requireTargetSegments(target);
  while (segments.length > 1 && /^(?:src|lib|init)$/.test(segments.at(-1)!)) segments.pop();
  return packageIdentity(segments.at(-1) ?? "") === packageIdentity(moduleName);
}

// RoactCompat re-exports React's element, ref, context, and binding APIs, and
// legacy Roact shares their semantics, so both resolve to React members
const REACT_PACKAGE_NAMES = ["React", "RoactCompat", "Roact"];

export function requireTargetIsReact(target: string): boolean {
  return REACT_PACKAGE_NAMES.some((name) => requireTargetIsModule(target, name));
}

function resolvePath(
  rawPath: string,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
): string {
  const normalized = normalizeExpressionText(rawPath);
  const direct = aliases.get(normalized);
  if (direct) return direct;

  const namespaceMatch = normalized.match(/^([A-Za-z_][A-Za-z0-9_]*)\.(.+)$/);
  if (namespaceMatch && reactNamespaces.has(namespaceMatch[1])) return `React.${namespaceMatch[2]}`;
  if (namespaceMatch && reactRobloxNamespaces.has(namespaceMatch[1])) return `ReactRoblox.${namespaceMatch[2]}`;
  return normalized;
}

function directCalls(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  const pending = [...node.namedChildren];
  while (pending.length > 0) {
    const child = pending.pop()!;
    if (child.type === "function_definition" || child.type === "function_declaration") continue;
    if (child.type === "function_call") result.push(child);
    pending.push(...child.namedChildren);
  }
  return result;
}

function hasDirectCreateElementCall(
  node: SyntaxNode,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
): boolean {
  return directCalls(node).some((call) => {
    const name = call.childForFieldName("name")?.text ?? "";
    const path = resolvePath(name, aliases, reactNamespaces, reactRobloxNamespaces);
    return path === "React.createElement" || path === "ReactRoblox.createPortal";
  });
}

function hasDirectHookCall(
  node: SyntaxNode,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
  importedHookKinds: Map<string, boolean>,
): boolean {
  return directCalls(node).some((call) => {
    const name = call.childForFieldName("name")?.text ?? "";
    const path = resolvePath(name, aliases, reactNamespaces, reactRobloxNamespaces);
    const normalizedName = normalizeExpressionText(name);
    const importedKind = importedHookKinds.get(normalizedName);
    if (importedKind !== undefined) return importedKind;
    const final = path.split(/[.:]/).at(-1) ?? "";
    return /^use[A-Z0-9_]/.test(final);
  });
}

// Only direct element returns count, so story and mount functions that render into a root do not
function returnsOnlyElements(
  body: SyntaxNode,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
): boolean {
  let returnsElement = false;
  const pending = [...body.namedChildren];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === "function_definition" || node.type === "function_declaration") continue;
    if (node.type !== "return_statement") {
      pending.push(...node.namedChildren);
      continue;
    }
    const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
    if (values.length === 0 || (values.length === 1 && values[0].type === "nil")) continue;
    if (values.length !== 1 || values[0].type !== "function_call") return false;
    const name = values[0].childForFieldName("name")?.text ?? "";
    const path = resolvePath(name, aliases, reactNamespaces, reactRobloxNamespaces);
    if (path !== "React.createElement" && path !== "ReactRoblox.createPortal") return false;
    returnsElement = true;
  }
  return returnsElement;
}

function isMemoWrappedFunction(
  node: SyntaxNode,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
): boolean {
  const argumentsNode = node.parent;
  const call = argumentsNode?.type === "arguments" ? argumentsNode.parent : null;
  if (!call || call.type !== "function_call") return false;
  const name = call.childForFieldName("name")?.text ?? "";
  return resolvePath(name, aliases, reactNamespaces, new Set()) === "React.memo";
}

function isReturnedFunction(node: SyntaxNode): boolean {
  return node.parent?.type === "expression_list" && node.parent.parent?.type === "return_statement";
}

function isNestedFunction(node: SyntaxNode): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "function_definition" || current.type === "function_declaration") return true;
  }
  return false;
}

// The path a value is stored under, such as `this.Page` for `this.Page = value`
// or `Components.Toggle` for a field of `local Components = { Toggle = value }`
function storedValuePath(value: SyntaxNode): { path: string; target: SyntaxNode } | null {
  const parent = value.parent;

  if (parent?.type === "field") {
    const key = parent.namedChildren[0];
    if (parent.text.trimStart().startsWith("[") || key?.type !== "identifier" || parent.namedChildren[1]?.id !== value.id) return null;
    const table = parent.parent;
    const owner = table?.type === "table_constructor" ? storedValuePath(table) : null;
    return { path: owner ? `${owner.path}.${key.text}` : key.text, target: key };
  }

  const statement = parent?.type === "expression_list" ? parent.parent : null;
  if (statement?.type !== "assignment_statement") return null;
  const index = parent!.namedChildren.findIndex((child) => child.id === value.id);
  const target = variableListTargets(statement.namedChildren.find((child) => child.type === "variable_list"))[index];
  if (target?.type !== "identifier" && target?.type !== "dot_index_expression") return null;
  return { path: normalizeExpressionText(target.text), target };
}

function hasValueReturn(body: SyntaxNode): boolean {
  const pending = [...body.namedChildren];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === "function_definition" || node.type === "function_declaration") continue;
    if (node.type !== "return_statement") {
      pending.push(...node.namedChildren);
      continue;
    }
    const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
    if (values.some((value) => value.type !== "nil")) return true;
  }
  return false;
}

function isMemberOrKeyName(identifier: SyntaxNode): boolean {
  const parent = identifier.parent;
  if (parent?.type === "dot_index_expression" || parent?.type === "method_index_expression")
    return parent.namedChildren[0]?.id !== identifier.id;
  return parent?.type === "field"
    && parent.namedChildren.length === 2
    && parent.namedChildren[0]?.id === identifier.id
    && !parent.text.trimStart().startsWith("[");
}

// The last name in `Hooks.useThing = function` or `{ useThing = function }`
function storedFieldName(node: SyntaxNode): string | null {
  if (node.type !== "function_definition") return null;
  if (node.parent?.type === "field") {
    const name = node.parent.childForFieldName("name");
    return name?.type === "identifier" ? name.text : null;
  }
  return storedValuePath(node)?.path.split(".").at(-1) ?? null;
}

// True when the file only ever calls the function by its name, as a helper or a
// factory is used, and never hands the function itself to anything
function isOnlyCalledDirectly(path: string, declaredAt: SyntaxNode, allNodes: SyntaxNode[]): boolean {
  const referenceType = path.includes(".") ? "dot_index_expression" : "identifier";
  let called = false;

  for (const node of allNodes) {
    if (node.type !== referenceType || node.id === declaredAt.id || normalizeExpressionText(node.text) !== path) continue;
    const parent = node.parent;
    // `x.Name` and `{ Name = ... }` use the same identifier text without referring to the function
    if (referenceType === "identifier" && isMemberOrKeyName(node)) continue;
    if (parent?.type !== "function_call" || parent.childForFieldName("name")?.id !== node.id) return false;
    called = true;
  }

  return called;
}

function isModuleReturnedFunction(node: SyntaxNode): boolean {
  const expressionList = node.parent;
  const returnStatement = expressionList?.type === "expression_list" ? expressionList.parent : null;
  if (!returnStatement || returnStatement.type !== "return_statement") return false;
  let current = returnStatement.parent;
  while (current) {
    if (current.type === "function_definition" || current.type === "function_declaration") return false;
    current = current.parent;
  }
  return true;
}

function statementLocals(statement: SyntaxNode, locals: Set<string>): Set<string> {
  if (statement.type === "variable_declaration") {
    const beforeEquals = statement.text.split("=")[0] ?? "";
    const localPart = beforeEquals.replace(/^\s*local\s+/, "");
    for (const piece of localPart.split(",")) {
      const match = piece.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (match) locals.add(match[1]);
    }
  } else if (statement.type === "function_declaration") {
    const name = statement.childForFieldName("name")?.text;
    if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) locals.add(name);
  } else if (statement.type === "for_statement") {
    for (const name of loopBindingNames(statement)) locals.add(name);
  }
  return locals;
}

function collectDirectLocals(body: SyntaxNode | null): Set<string> {
  const locals = new Set<string>();
  if (!body) return locals;

  for (const child of body.namedChildren) {
    if (child.type !== "for_statement") statementLocals(child, locals);
  }

  return locals;
}

function declaresOwnLocal(owner: FunctionInfo, name: string, functionByNode: Map<number, FunctionInfo>): boolean {
  if (!owner.body) return false;
  for (const node of walk(owner.body)) {
    if (statementLocals(node, new Set()).has(name) && nearestFunctionInfo(node, functionByNode) === owner) return true;
  }
  return false;
}

function nearestFunctionInfo(node: SyntaxNode, functionByNode: Map<number, FunctionInfo>): FunctionInfo | null {
  let current = node.parent;
  while (current) {
    const info = functionByNode.get(nodeKey(current));
    if (info) return info;
    current = current.parent;
  }
  return null;
}

function declarationCall(node: SyntaxNode): SyntaxNode | null {
  if (node.type !== "variable_declaration") return null;
  for (const child of walk(node)) {
    if (child.type === "function_call") return child;
    if (!sameNode(child, node) && (child.type === "function_definition" || child.type === "function_declaration")) return null;
  }
  return null;
}

function declarationNames(node: SyntaxNode): string[] {
  if (node.type !== "variable_declaration") return [];
  const assignment = node.namedChildren.find((child) => child.type === "assignment_statement");
  const variableList = assignment?.namedChildren.find((child) => child.type === "variable_list");
  return variableListTargets(variableList).filter((child) => child.type === "identifier").map((child) => child.text);
}

function declarationExpressions(node: SyntaxNode): SyntaxNode[] {
  if (node.type !== "variable_declaration") return [];
  const assignment = node.namedChildren.find((child) => child.type === "assignment_statement");
  const expressionList = assignment?.namedChildren.find((child) => child.type === "expression_list");
  return expressionList?.namedChildren ?? [];
}

function isSyntacticallyStableInitializer(node: SyntaxNode | undefined): boolean {
  if (!node) return false;
  return ["nil", "true", "false", "number", "string", "string_content"].includes(node.type)
    || /^(?:nil|true|false|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.test(node.text.trim());
}


function finalCallMember(path: string): string {
  return path.split(/[.:]/).at(-1) ?? path;
}

function expressionCreatesInstance(
  node: SyntaxNode | undefined,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
): boolean {
  if (!node) return false;
  const text = node.text.trim();
  if (/^(?:workspace|game|script)(?:\.|:|$)/.test(text)) return true;

  for (const candidate of walk(node)) {
    if (candidate.type !== "function_call") continue;
    const rawPath = candidate.childForFieldName("name")?.text ?? "";
    const path = resolvePath(rawPath, aliases, reactNamespaces, reactRobloxNamespaces);
    if (path === "Instance.new" || INSTANCE_FACTORY_MEMBERS.has(finalCallMember(path))) return true;
  }
  return false;
}

function expressionIsStableEngineObject(
  node: SyntaxNode | undefined,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
): boolean {
  if (!node) return false;
  const calls = [...walk(node)].filter((candidate) => candidate.type === "function_call");
  if (calls.length !== 1) return false;
  const rawPath = calls[0].childForFieldName("name")?.text ?? "";
  const path = resolvePath(rawPath, aliases, reactNamespaces, reactRobloxNamespaces);
  return STABLE_ENGINE_FACTORY_MEMBERS.has(finalCallMember(path));
}

function memoReturnsInstance(
  callback: SyntaxNode | undefined,
  aliases: Map<string, string>,
  reactNamespaces: Set<string>,
  reactRobloxNamespaces: Set<string>,
): boolean {
  if (!callback || callback.type !== "function_definition") return false;
  for (const candidate of walk(callback)) {
    if (candidate.type !== "return_statement") continue;
    if (expressionCreatesInstance(candidate, aliases, reactNamespaces, reactRobloxNamespaces)) return true;
  }
  return false;
}

function isEmptyDependencyTable(node: SyntaxNode | undefined): boolean {
  return Boolean(node?.type === "table_constructor" && node.namedChildren.every((child) => child.type !== "field"));
}


function importedHookKinds(
  declarations: SyntaxNode[],
  project: ProjectModel | undefined,
  origin: RequireOrigin | undefined,
): Map<string, boolean> {
  const result = new Map<string, boolean>();
  if (!project) return result;

  for (const declaration of declarations) {
    const match = declaration.text.match(
      /^\s*local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\((.*?)\)\s*$/s,
    );
    if (!match || !/^[uU]se[A-Z0-9_]/.test(match[1])) continue;
    const kind = resolveModuleReference(
      normalizeRequireTarget(match[2], origin),
      project.reactHookModules,
    );
    if (kind === true || (kind === false && match[1].startsWith("u"))) result.set(match[1], kind);
  }
  return result;
}

// Pairs each name of `local a, b = x, y` with its value
function declaredValues(declaration: SyntaxNode): Array<{ name: string; value: SyntaxNode }> {
  const assignment = declaration.namedChildren.find((child) => child.type === "assignment_statement");
  const values = assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];

  return variableListTargets(assignment?.namedChildren.find((child) => child.type === "variable_list"))
    .slice(0, values.length)
    .map((target, index) => ({ name: target.text, value: unwrapExpression(values[index]!) }));
}

export function buildReactModel(root: SyntaxNode, project?: ProjectModel, origin?: RequireOrigin): ReactModel {
  const reactNamespaces = new Set<string>();
  const reactRobloxNamespaces = new Set<string>();
  const aliases = new Map<string, string>();
  const stateSetters = new Map<string, string>();
  const stateValues = new Map<string, string>();
  const stateBindings: StateBinding[] = [];
  const refVariables = new Set<string>();
  const bindingSetters = new Set<string>();
  const stableVariables = new Set<string>();
  const refVariablesByFunction = new Map<number, Set<string>>();
  const stableVariablesByFunction = new Map<number, Set<string>>();
  const externalMutableVariablesByFunction = new Map<number, Set<string>>();
  const instanceVariablesByFunction = new Map<number, Set<string>>();

  const allNodes = [...walk(root)];
  const declarations = allNodes.filter((node) => node.type === "variable_declaration");
  const projectHookKinds = importedHookKinds(declarations, project, origin);
  let isReactFile = false;

  const locals = declarations.flatMap(declaredValues);

  for (const { name, value } of locals) {
    const target = value.type === "function_call" && value.namedChildren[0]?.text === "require"
      ? value.namedChildren.find((child) => child.type === "arguments")?.namedChildren[0]?.text
      : undefined;
    if (!target) continue;
    if (requireTargetIsModule(target, "ReactRoblox")) {
      reactRobloxNamespaces.add(name);
      isReactFile = true;
    } else if (requireTargetIsReact(target)) {
      reactNamespaces.add(name);
      isReactFile = true;
    }
  }

  for (const node of allNodes) {
    if (node.type !== "function_call") continue;
    const rawPath = normalizeExpressionText(node.childForFieldName("name")?.text ?? "");
    const memberMatch = rawPath.match(/^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/);
    if (!memberMatch) continue;
    const [, namespace, member] = memberMatch;
    if (namespace === "React" && REACT_MEMBERS.has(member)) {
      reactNamespaces.add(namespace);
      isReactFile = true;
    } else if (namespace === "ReactRoblox" && ["createRoot", "createPortal"].includes(member)) {
      reactRobloxNamespaces.add(namespace);
      isReactFile = true;
    }
  }

  for (const { name, value } of locals) {
    const [namespace, member] = value.type === "dot_index_expression" ? value.namedChildren.map((child) => child.text) : [];
    if (!namespace || !member) continue;
    if (reactNamespaces.has(namespace) && REACT_MEMBERS.has(member)) aliases.set(name, `React.${member}`);
    if (reactRobloxNamespaces.has(namespace) && ["createRoot", "createPortal"].includes(member)) {
      aliases.set(name, `ReactRoblox.${member}`);
    }
  }

  const functions: FunctionInfo[] = [];
  const functionByNode = new Map<number, FunctionInfo>();

  for (const node of allNodes) {
    if (node.type !== "function_declaration" && node.type !== "function_definition") continue;
    const name = getFunctionName(node);
    const body = node.childForFieldName("body");
    const parameters = identifiersFromParameters(node.childForFieldName("parameters"));
    const info: FunctionInfo = {
      node,
      body,
      name,
      parameters,
      isHook: Boolean(isReactFile && /^use[A-Z0-9_]/.test(name ?? storedFieldName(node) ?? "")),
      isComponent: false,
    };
    functions.push(info);
    functionByNode.set(nodeKey(node), info);
  }

  const functionsBySimpleName = new Map<string, FunctionInfo[]>();
  for (const info of functions) {
    if (!info.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(info.name)) continue;
    const existing = functionsBySimpleName.get(info.name) ?? [];
    existing.push(info);
    functionsBySimpleName.set(info.name, existing);
  }

  // Like imported hooks, a local function named like a hook only counts as one
  // when it calls a hook, so calling a plain helper does not make a component
  const hookKinds = new Map(projectHookKinds);
  const localHookNames = new Set(
    functions
      .filter((info) => info.isHook && info.name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(info.name) && !projectHookKinds.has(info.name))
      .map((info) => info.name!),
  );
  for (const name of localHookNames) hookKinds.set(name, false);
  for (let changed = true; changed;) {
    changed = false;
    for (const name of localHookNames) {
      if (hookKinds.get(name)) continue;
      const callsHook = (functionsBySimpleName.get(name) ?? []).some((info) =>
        info.body && hasDirectHookCall(info.body, aliases, reactNamespaces, reactRobloxNamespaces, hookKinds),
      );
      if (!callsHook) continue;
      hookKinds.set(name, true);
      changed = true;
    }
  }

  const functionPaths = new Map<FunctionInfo, { path: string; declaredAt: SyntaxNode | null }>();
  const functionsByPath = new Map<string, FunctionInfo[]>();
  for (const info of functions) {
    const stored = info.node.type === "function_definition" ? storedValuePath(info.node) : null;
    const path = info.name ?? stored?.path;
    if (!path) continue;
    const declaredAt = info.node.type === "function_declaration" ? info.node.childForFieldName("name") : stored?.target ?? null;
    functionPaths.set(info, { path, declaredAt });
    functionsByPath.set(path, [...(functionsByPath.get(path) ?? []), info]);
  }

  for (const info of functions) {
    if (!isReactFile || !info.body || info.isHook) continue;
    const named = functionPaths.get(info);
    const pascalName = Boolean(named && /^(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Z][A-Za-z0-9_]*$/.test(named.path));
    const hasHooks = hasDirectHookCall(
      info.body,
      aliases,
      reactNamespaces,
      reactRobloxNamespaces,
      hookKinds,
    );
    const renders = hasDirectCreateElementCall(info.body, aliases, reactNamespaces, reactRobloxNamespaces);
    // A callback nested in another function, such as an event handler or task,
    // is not a component just because it calls a hook. Named and returned
    // functions can still be local or factory-made components
    const hookEvidence = hasHooks && (pascalName || isReturnedFunction(info.node) || !isNestedFunction(info.node));
    // Without hooks, building elements only marks a component when the function
    // returns something and is not just called as a helper or factory
    const rendersAsComponent = pascalName
      && renders
      && hasValueReturn(info.body)
      && !(named?.declaredAt && isOnlyCalledDirectly(named.path, named.declaredAt, allNodes));
    if (hookEvidence || isMemoWrappedFunction(info.node, aliases, reactNamespaces) || rendersAsComponent) {
      info.isComponent = true;
    } else if (
      !info.name
      && isModuleReturnedFunction(info.node)
      && (hasHooks || (info.parameters.length <= 1 && returnsOnlyElements(info.body, aliases, reactNamespaces, reactRobloxNamespaces)))
    ) {
      info.isComponent = true;
    }
  }

  for (const call of allNodes) {
    if (call.type !== "function_call") continue;
    const rawPath = call.childForFieldName("name")?.text ?? "";
    const path = resolvePath(rawPath, aliases, reactNamespaces, reactRobloxNamespaces);
    if (path !== "React.createElement") continue;
    const component = call.childForFieldName("arguments")?.namedChildren[0];
    const inline = component?.type === "function_definition" && functionByNode.get(nodeKey(component));
    if (inline) inline.isComponent = true;
    const element = normalizeExpressionText(component?.text ?? "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(element)) continue;
    for (const info of functionsByPath.get(element) ?? []) info.isComponent = true;
  }

  const addScopedVariable = (map: Map<number, Set<string>>, owner: FunctionInfo | null, name: string): void => {
    if (!owner) return;
    const key = nodeKey(owner.node);
    const names = map.get(key) ?? new Set<string>();
    names.add(name);
    map.set(key, names);
  };
  const hasOnlyStableDependencies = (deps: SyntaxNode | undefined, owner: FunctionInfo | null): boolean => {
    if (isEmptyDependencyTable(deps)) return true;
    if (!owner || deps?.type !== "table_constructor") return false;
    const stable = stableVariablesByFunction.get(nodeKey(owner.node));
    return deps.namedChildren
      .filter((child) => child.type === "field")
      .every((field) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(field.text) && Boolean(stable?.has(field.text)));
  };

  for (const declaration of declarations) {
    const names = declarationNames(declaration);
    const expressions = declarationExpressions(declaration);
    const owner = nearestFunctionInfo(declaration, functionByNode);

    for (let index = 0; index < names.length; index += 1) {
      const expression = expressions[index] ?? expressions[0];
      if (isSyntacticallyStableInitializer(expression) || expressionIsStableEngineObject(expression, aliases, reactNamespaces, reactRobloxNamespaces)) {
        stableVariables.add(names[index]);
        addScopedVariable(stableVariablesByFunction, owner, names[index]);
      }
      if (expressionCreatesInstance(expression, aliases, reactNamespaces, reactRobloxNamespaces)) {
        addScopedVariable(externalMutableVariablesByFunction, owner, names[index]);
        addScopedVariable(instanceVariablesByFunction, owner, names[index]);
      }
    }

    const call = declarationCall(declaration);
    if (!call) continue;
    const rawPath = call.childForFieldName("name")?.text ?? "";
    const path = resolvePath(rawPath, aliases, reactNamespaces, reactRobloxNamespaces);
    const args = call.childForFieldName("arguments")?.namedChildren ?? [];

    if (path === "React.joinBindings" && names.length >= 1) {
      stableVariables.add(names[0]);
      addScopedVariable(stableVariablesByFunction, owner, names[0]);
      addScopedVariable(externalMutableVariablesByFunction, owner, names[0]);
    } else if (path === "React.useState" && names.length >= 2) {
      const [valueName, setterName] = names;
      stateSetters.set(setterName, valueName);
      stateValues.set(valueName, setterName);
      stableVariables.add(setterName);
      addScopedVariable(stableVariablesByFunction, owner, setterName);
      stateBindings.push({
        valueName,
        setterName,
        declaration,
        call,
        initializer: args[0] ?? null,
        owner,
      });
    } else if (path === "React.useReducer" && names.length >= 2) {
      stableVariables.add(names[1]);
      addScopedVariable(stableVariablesByFunction, owner, names[1]);
    } else if (path === "React.useBinding" && names.length >= 1) {
      stableVariables.add(names[0]);
      addScopedVariable(stableVariablesByFunction, owner, names[0]);
      if (names.length >= 2) {
        stableVariables.add(names[1]);
        bindingSetters.add(names[1]);
        addScopedVariable(stableVariablesByFunction, owner, names[1]);
      }
    } else if (path === "React.useMemo" && names.length >= 1) {
      if (hasOnlyStableDependencies(args[1], owner)) {
        stableVariables.add(names[0]);
        addScopedVariable(stableVariablesByFunction, owner, names[0]);
      }
      if (memoReturnsInstance(args[0], aliases, reactNamespaces, reactRobloxNamespaces)) {
        addScopedVariable(externalMutableVariablesByFunction, owner, names[0]);
        addScopedVariable(instanceVariablesByFunction, owner, names[0]);
      }
    } else if (path === "React.useCallback" && names.length >= 1 && hasOnlyStableDependencies(args[1], owner)) {
      // Callbacks with only stable dependencies keep a stable identity. Their own stale captures are
      // diagnosed on the useCallback dependency table instead of cascading into every
      // effect that consumes the callback.
      stableVariables.add(names[0]);
      addScopedVariable(stableVariablesByFunction, owner, names[0]);
    } else if (path === "React.useRef" && names.length >= 1) {
      stableVariables.add(names[0]);
      refVariables.add(names[0]);
      addScopedVariable(stableVariablesByFunction, owner, names[0]);
      addScopedVariable(refVariablesByFunction, owner, names[0]);
    }
  }

  // React state/binding hooks can be assigned into previously declared locals.
  // The setter/Binding contracts are still stable even when the declaration and hook
  // call are split across statements. Rules-of-hooks separately reports conditional calls.
  for (const assignment of allNodes) {
    if (assignment.type !== "assignment_statement" || assignment.parent?.type === "variable_declaration") continue;
    const owner = nearestFunctionInfo(assignment, functionByNode);
    if (!owner || (!owner.isComponent && !owner.isHook)) continue;
    const variableList = assignment.namedChildren.find((child) => child.type === "variable_list");
    const expressionList = assignment.namedChildren.find((child) => child.type === "expression_list");
    const names = variableListTargets(variableList).filter((child) => child.type === "identifier").map((child) => child.text);
    const expression = expressionList?.namedChildren[0];
    if (!expression || expression.type !== "function_call") continue;
    const rawPath = expression.childForFieldName("name")?.text ?? "";
    const path = resolvePath(rawPath, aliases, reactNamespaces, reactRobloxNamespaces);

    if (path === "React.useState" && names.length >= 2) {
      stableVariables.add(names[1]);
      addScopedVariable(stableVariablesByFunction, owner, names[1]);
    } else if (path === "React.useBinding" && names.length >= 1) {
      stableVariables.add(names[0]);
      addScopedVariable(stableVariablesByFunction, owner, names[0]);
      addScopedVariable(externalMutableVariablesByFunction, owner, names[0]);
      if (names.length >= 2) {
        stableVariables.add(names[1]);
        bindingSetters.add(names[1]);
        addScopedVariable(stableVariablesByFunction, owner, names[1]);
      }
    }
  }

  // Binding-like values are stable mutable handles. Custom React-Luau animation hooks
  // often return bindings without the analyzer knowing the hook implementation. Infer
  // them from Binding-only APIs instead of requiring them in dependency arrays.
  const declaringFunction = (node: SyntaxNode, name: string): FunctionInfo | null => {
    for (let owner = nearestFunctionInfo(node, functionByNode); owner; owner = nearestFunctionInfo(owner.node, functionByNode)) {
      if (owner.parameters.includes(name) || declaresOwnLocal(owner, name, functionByNode)) return owner;
    }
    return null;
  };
  const markBinding = (owner: FunctionInfo | null, name: string): void => {
    if (!owner || (!owner.isComponent && !owner.isHook)) return;
    stableVariables.add(name);
    addScopedVariable(stableVariablesByFunction, owner, name);
    addScopedVariable(externalMutableVariablesByFunction, owner, name);
  };
  for (const call of allNodes) {
    if (call.type !== "function_call") continue;
    const rawPath = normalizeExpressionText(call.childForFieldName("name")?.text ?? "");
    const match = rawPath.match(/^([A-Za-z_][A-Za-z0-9_]*):(?:getValue|map)$/);
    if (!match) continue;
    // The binding belongs to the function that declares it, often a component whose callback reads it
    markBinding(declaringFunction(call, match[1]), match[1]);
  }
  // `binding:map(...)` makes another binding
  for (const declaration of declarations) {
    const names = declarationNames(declaration);
    const expressions = declarationExpressions(declaration);
    names.forEach((name, index) => {
      const expression = expressions[index];
      if (!expression || expression.type !== "function_call") return;
      if (!/^[A-Za-z_][\w.]*:map$/.test(normalizeExpressionText(expression.childForFieldName("name")?.text ?? ""))) return;
      markBinding(nearestFunctionInfo(declaration, functionByNode), name);
    });
  }

  const stableHookCalls = new Set<number>();
  for (const call of allNodes) {
    if (call.type !== "function_call") continue;
    const path = resolvePath(call.childForFieldName("name")?.text ?? "", aliases, reactNamespaces, reactRobloxNamespaces);
    const args = call.childForFieldName("arguments")?.namedChildren ?? [];
    if (path === "React.useRef" || ((path === "React.useCallback" || path === "React.useMemo") && hasOnlyStableDependencies(args[1], nearestFunctionInfo(call, functionByNode)))) {
      stableHookCalls.add(nodeKey(call));
    }
  }

  const componentLocals = new Map<number, Set<string>>();
  for (const info of functions) {
    if (!info.isComponent && !info.isHook) continue;
    const names = collectDirectLocals(info.body);
    for (const parameter of info.parameters) names.add(parameter);
    componentLocals.set(nodeKey(info.node), names);
  }

  return {
    allNodes,
    isReactFile,
    reactNamespaces,
    reactRobloxNamespaces,
    aliases,
    stateSetters,
    stateValues,
    stateBindings,
    refVariables,
    bindingSetters,
    stableVariables,
    refVariablesByFunction,
    stableVariablesByFunction,
    stableHookCalls,
    externalMutableVariablesByFunction,
    instanceVariablesByFunction,
    componentLocals,
    functions,
    functionByNode,
  };
}
