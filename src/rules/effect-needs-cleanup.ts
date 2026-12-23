import type { SyntaxNode } from "../syntax";
import type { CleanupClassSummary, DiagnosticInput, FixPreview, FunctionInfo, RuleContext, RuleDefinition, Severity } from "../types";
import { calledHookSummary } from "../ast/hook-returns";
import { reactApiPath, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { sameNode } from "../ast/walk";
import { isPropertyName } from "../ast/captures";
import { moduleCleanupClass } from "../ast/cleanup-class";
import { cleanupText } from "../ast/cleanup-text";
import { dependencyCleanupClass } from "../dependency-modules";
import { normalizeRequireTarget, resolveModuleReference } from "../module-resolution";
import { finalCallMember, functionYieldPoint, knownYieldReason } from "../roblox-semantics";
import { callNameNode, declarationNames, fieldName, firstFunctionArgument, functionInfoForNode } from "./helpers";

interface Resource {
  call: SyntaxNode;
  label: string;
  variable: string | null;
  detail?: string;
  severity?: Severity;
  /** The call returns the function that undoes it, so returning it from the effect is the cleanup */
  returnsCleanup?: boolean;
  cleanupMatches(text: string, variable: string | null, call: SyntaxNode): boolean;
  /** Whether the cleanup of another effect sets a flag in a ref that this work checks, such as `mounted.current = false` */
  stopsWithComponent?(text: string): boolean;
}

export const CONNECTION_RETURNING_METHODS = new Set(["BindToSimulation", "SubscribeAsync", "OnUpdate"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function connectionOwnerExpression(rawPath: string): string | null {
  const connected = rawPath.match(/^(.*):(?:[Cc]onnect|Once)$/s)?.[1];
  if (!connected) return null;

  const signalMethod = connected.match(/^(.*):(?:GetPropertyChangedSignal|GetAttributeChangedSignal)\s*\(.*\)$/s);
  if (signalMethod) return signalMethod[1]?.trim() || null;

  const eventProperty = connected.match(/^(.*)\.[A-Za-z_][A-Za-z0-9_]*$/s);
  return eventProperty?.[1]?.trim() || null;
}

function declarationExpressions(node: SyntaxNode): SyntaxNode[] {
  if (node.type !== "variable_declaration") return [];
  const assignment = node.namedChildren.find((child) => child.type === "assignment_statement");
  const expressionList = assignment?.namedChildren.find((child) => child.type === "expression_list");
  return expressionList?.namedChildren ?? [];
}

function initializerCreatesInstance(initializer: SyntaxNode | undefined, context: RuleContext): boolean {
  if (!initializer) return false;
  for (const candidate of context.walk(initializer)) {
    if (candidate.type !== "function_call") continue;
    const path = context.resolveCallPath(context.getCallPath(candidate) ?? "");
    if (path === "Instance.new" || /:Clone$/.test(path)) return true;
  }
  return false;
}

function bodyDeclaresInstanceBefore(
  body: SyntaxNode | null,
  beforeIndex: number,
  expression: string,
  context: RuleContext,
): boolean {
  if (!body) return false;
  for (const child of body.namedChildren) {
    if (child.startIndex >= beforeIndex) break;
    if (child.type !== "variable_declaration") continue;
    const names = declarationNames(child);
    const index = names.indexOf(expression);
    if (index === -1) continue;
    if (initializerCreatesInstance(declarationExpressions(child)[index], context)) return true;
  }
  return false;
}

function isProvenInstanceExpression(
  expression: string | null,
  call: SyntaxNode,
  context: RuleContext,
  callback: FunctionInfo,
): boolean {
  if (!expression || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(expression)) return false;
  const callbackInstances = context.model.instanceVariablesByFunction.get(callback.node.id);
  if (callbackInstances?.has(expression)) return true;
  if (bodyDeclaresInstanceBefore(callback.body, call.startIndex, expression, context)) return true;

  const effectOwner = context.nearestFunction(callback.node);
  if (effectOwner) {
    const ownerInstances = context.model.instanceVariablesByFunction.get(effectOwner.node.id);
    if (ownerInstances?.has(expression)) return true;
  }
  return Boolean(effectOwner && bodyDeclaresInstanceBefore(effectOwner.body, callback.node.startIndex, expression, context));
}

// Destroying an Instance destroys its descendants, which disconnects their events
function parentedInstanceAncestors(
  expression: string,
  call: SyntaxNode,
  context: RuleContext,
  callback: FunctionInfo,
): string[] {
  const bodyText = callback.body?.text ?? "";
  const ancestors: string[] = [];
  let current = expression;

  while (ancestors.length < 16) {
    const parent = bodyText.match(
      new RegExp(`\\b${escapeRegExp(current)}\\s*\\.\\s*Parent\\s*=\\s*([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_.:\\[(])`),
    )?.[1];
    if (!parent || parent === expression || ancestors.includes(parent)) break;
    if (!isProvenInstanceExpression(parent, call, context, callback)) break;
    ancestors.push(parent);
    current = parent;
  }

  return ancestors;
}

function cleanupDestroysExpression(text: string, expression: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(expression)}\\s*:\\s*Destroy\\s*\\(`, "s").test(text);
}

function assignedVariableName(call: SyntaxNode, callback: FunctionInfo, context: RuleContext): string | null {
  let current = call.parent;
  // Where the call sits inside a table, such as `.connection` or `[]`
  let slot = "";
  while (current && !sameNode(current, callback.node)) {
    if (current.type === "field") slot = `${fieldName(current) ? `.${fieldName(current)}` : "[]"}${slot}`;
    if (current.type === "variable_declaration") {
      const names = declarationNames(current);
      const expressions = declarationExpressions(current);
      const index = expressions.findIndex((expression) => expression.startIndex <= call.startIndex && expression.endIndex >= call.endIndex);
      const name = (index >= 0 ? names[index] : undefined) ?? names[0];
      return name ? `${name}${slot}` : null;
    }
    if (current.type === "assignment_statement") {
      const targets = current.namedChildren.find((child) => child.type === "variable_list")?.namedChildren ?? [];
      if (slot && targets.length === 1) return `${targets[0]!.text.replace(/\s+/g, "")}${slot}`;
      const beforeCall = current.text.slice(0, Math.max(0, call.startIndex - current.startIndex));
      const match = beforeCall.match(/^\s*([A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]+\]|\s*\.[A-Za-z_][A-Za-z0-9_]*)*)\s*=\s*$/s);
      const target = match?.[1]?.replace(/\s+/g, "");
      if (target) return target;
      // A call can be nested inside a conditional/table initializer. In that case
      // keep walking so the surrounding variable declaration can own the resource.
    }
    if (current.type === "function_call" && context.getCallPath(current) === "table.insert") {
      const args = context.callArguments(current);
      const collection = args[0]?.text.replace(/\s+/g, "");
      // The inserted element has no name of its own, only its collection
      if (collection && args.length > 1 && args.at(-1)!.startIndex <= call.startIndex)
        return `${collection}[]`;
    }
    if (current.type === "function_definition" || current.type === "function_declaration") return null;
    current = current.parent;
  }
  return null;
}

// `a.b[key]` is owned by `a.b` and `a` as well, since cleanup may iterate either
function containingPaths(path: string): string[] {
  const result: string[] = [];
  for (let index = 1; index < path.length; index += 1) {
    if (path[index] === "." || path[index] === "[") result.push(path.slice(0, index));
  }
  return result.reverse();
}

// Older code and custom signals spell these `connect` and `disconnect`
const disconnects = (item: string) => new RegExp(`\\b${escapeRegExp(item)}\\s*:\\s*[Dd]isconnect\\s*\\(`);

function cancelsThread(text: string, item: string): boolean {
  const escaped = escapeRegExp(item);
  return new RegExp(`(?:task\\.cancel|coroutine\\.close)\\s*\\(\\s*${escaped}\\s*\\)`).test(text)
    || new RegExp(`p?call\\s*\\(\\s*(?:task\\.cancel|coroutine\\.close)\\s*,\\s*${escaped}\\s*\\)`).test(text);
}

// `cleanupText` writes an item of a list as `list[]`, whichever way a loop reaches it
function cleanupIteratesAndReleases(text: string, path: string, releases: (body: string, item: string) => boolean): boolean {
  return [path, ...containingPaths(path)].some((list) => releases(text, list.endsWith("[]") ? list : `${list}[]`));
}

function cleanupIteratesAndDisconnects(text: string, path: string): boolean {
  return cleanupIteratesAndReleases(text, path, (body, item) => disconnects(item).test(body));
}

function cleanupCallsDisposer(text: string, variable: string): boolean {
  const disposer = escapeRegExp(variable);
  return new RegExp(`(?:^|[^A-Za-z0-9_.:])(?:${disposer}\\s*\\(|(?:x?pcall|task\\.spawn|task\\.defer)\\s*\\(\\s*${disposer}\\s*[,)])`, "s").test(text);
}

function methodReceiver(call: SyntaxNode): SyntaxNode | null {
  const callee = call.namedChildren[0];
  return callee?.type === "method_index_expression" ? callee.namedChildren[0] ?? null : null;
}

// A resource passed into a method call belongs to that object from then on, whether passed directly or through its local
function handedTo(resource: Resource, callback: FunctionInfo, context: RuleContext): SyntaxNode | null {
  const call = resource.call;

  for (let child = call, current = call.parent; current && !sameNode(current, callback.node); child = current, current = current.parent) {
    if (current.type === "function_definition" || current.type === "function_declaration") return null;
    if (current.type !== "function_call" || child.type !== "arguments") continue;

    const receiver = methodReceiver(current);
    if (receiver && !isServiceExpression(receiver, context)) return receiver;
  }

  if (!callback.body || !resource.variable || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(resource.variable)) return null;

  for (const node of context.walk(callback.body)) {
    if (node.type !== "identifier" || node.text !== resource.variable || node.startIndex < call.endIndex) continue;
    if (node.parent?.type !== "arguments" || !node.parent.parent || context.nearestFunction(node) !== callback) continue;

    const receiver = methodReceiver(node.parent.parent);
    if (receiver && !isServiceExpression(receiver, context)) return receiver;
  }

  return null;
}

// Services like TweenService only use what is passed to them and never clean it up
function isServiceExpression(node: SyntaxNode, context: RuleContext): boolean {
  const value = resolveLocalValue(context, node)?.value ?? node;
  return /^game\s*:\s*GetService\s*\(/.test(value.text.trim());
}

/** Reads the class or function a local refers to, from the module it requires or from this file */
export function readClass(object: SyntaxNode, context: RuleContext): CleanupClassSummary | null {
  const value = resolveLocalValue(context, object)?.value;
  if (!value) return null;

  if (value.type !== "function_call" || context.getCallPath(value) !== "require") {
    return context.nearestFunction(value.parent ?? value) ? null : moduleCleanupClass(context.root, object).summary;
  }

  const target = context.callArguments(value)[0];
  if (!target) return null;

  const scanned = resolveModuleReference(normalizeRequireTarget(target.text, context), context.project.sourceEffects);
  if (scanned) return scanned.cleanupClass ?? null;

  return dependencyCleanupClass(target.text, context);
}

// Everything an expression can hold, following locals, and refs to what they start with or are assigned
function heldValues(expression: SyntaxNode, context: RuleContext, depth = 0): SyntaxNode[] {
  if (depth > 4) return [];
  const value = unwrapExpression(resolveLocalValue(context, expression)?.value ?? expression);
  const ref = refOf(value, context);
  if (!ref) return [value];

  const assigned = [...context.walk()].flatMap((node) => {
    if (node.type !== "assignment_statement" || node.parent?.type === "variable_declaration") return [];
    const target = node.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
    const source = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    return target && source && refOf(target, context)?.id === ref.id ? [source] : [];
  });
  const initial = context.callArguments(ref)[0];
  return [...(initial ? [initial] : []), ...assigned].flatMap((source) => heldValues(source, context, depth + 1));
}

// The useRef call behind `ref.current`
function refOf(node: SyntaxNode, context: RuleContext): SyntaxNode | null {
  const [object, field] = node.type === "dot_index_expression" ? node.namedChildren : [];
  if (object?.type !== "identifier" || field?.text !== "current") return null;
  const ref = resolveLocalValue(context, object)?.value;
  return ref?.type === "function_call" && context.resolveCallPath(context.getCallPath(ref) ?? "") === "React.useRef" ? ref : null;
}

// Follows the owner to where it is built, such as `local trove = Trove.new()`, and reads that class
function ownerClass(owner: SyntaxNode, context: RuleContext): CleanupClassSummary | null {
  for (const value of heldValues(owner, context)) {
    for (const node of context.walk(value)) {
      if (node.type !== "dot_index_expression" && node.type !== "method_index_expression") continue;

      const [object, member] = node.namedChildren;
      if (object?.type !== "identifier" || !member) continue;

      const summary = readClass(object, context);
      if (summary?.constructors.includes(member.text)) return summary;
    }
  }

  return null;
}

// Paths that hold the same object, such as `trove` and the ref it was read from or put in
function ownerNames(owner: SyntaxNode, callback: FunctionInfo, context: RuleContext): string[] {
  const name = owner.text.replace(/\s+/g, "");
  const names = [name];
  const value = owner.type === "identifier" ? resolveLocalValue(context, owner)?.value : null;
  if (value && refOf(value, context)) names.push(value.text.replace(/\s+/g, ""));

  for (const node of callback.body ? context.walk(callback.body) : []) {
    if (node.type !== "assignment_statement" || node.parent?.type === "variable_declaration") continue;
    const target = node.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
    const source = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    if (target && source && refOf(target, context) && source.text.replace(/\s+/g, "") === name) names.push(target.text.replace(/\s+/g, ""));
  }

  return names;
}

// `trove:Connect(signal, fn)` makes a connection the trove owns, which only its class can show
function classReceiver(call: SyntaxNode, context: RuleContext): SyntaxNode | null {
  const receiver = methodReceiver(call);
  return receiver && ownerClass(receiver, context) ? receiver : null;
}

function ownedResourceFinding(resource: Resource, owner: SyntaxNode, cleanup: string[], callback: FunctionInfo, context: RuleContext): DiagnosticInput | null {
  const name = owner.text.replace(/\s+/g, "");
  const methods = ownerCleanupMethods(owner, cleanup, callback, context);
  const finding = (message: string, help: string): DiagnosticInput => ({
    node: callNameNode(resource.call),
    severity: resource.severity ?? "warning",
    message,
    help,
  });

  if (methods.length === 0) {
    return finding(
      `Effect hands a ${resource.label} to ${name}, but its cleanup never cleans ${name}`,
      `Clean ${name} in the returned cleanup, or release the ${resource.label} there directly`,
    );
  }

  const summary = ownerClass(owner, context);
  const calls = methods.map((method) => `${name}:${method}`).join(", ");

  // A class that cannot be read, such as a package that is not installed, proves nothing wrong
  if (!summary || methods.some((method) => summary.releasing.includes(method))) return null;

  return finding(
    `Effect hands a ${resource.label} to ${name}, but ${calls} in its cleanup ${methods.length > 1 ? "do" : "does"} not release what ${name} holds`,
    `Call the method of ${name} that disconnects or destroys what it holds in the returned cleanup`,
  );
}

// Local functions the effect declares in its own scope, including inside its branches and loops
function localFunctionByName(callback: FunctionInfo, name: string, context: RuleContext): SyntaxNode | null {
  if (!callback.body) return null;
  for (const child of context.walk(callback.body)) {
    if (child.type !== "function_declaration" && child.type !== "variable_declaration") continue;
    if (context.nearestFunction(child) !== callback) continue;
    if (child.type === "function_declaration") {
      if (child.childForFieldName("name")?.text === name) return child;
      continue;
    }
    const match = child.text.match(new RegExp(`^\\s*local\\s+${escapeRegExp(name)}\\s*=\\s*function\\b`, "s"));
    if (!match) continue;
    return [...context.walk(child)].find((node) => node.type === "function_definition") ?? null;
  }
  return null;
}

function functionArgument(expression: SyntaxNode | undefined, callback: FunctionInfo, context: RuleContext): SyntaxNode | null {
  const node = expression && unwrapExpression(expression);
  if (node?.type === "function_definition") return node;
  if (node?.type === "identifier") return localFunctionByName(callback, node.text, context) ?? outerFunction(node, context);
  return null;
}

// A function the component or module declares, also when it is wrapped in `useCallback`
function outerFunction(name: SyntaxNode, context: RuleContext): SyntaxNode | null {
  const resolved = resolveLocalValue(context, name);
  if (resolved?.returnIndex !== 0) return null;

  const value = resolved.value.type === "function_call" && reactApiPath(context, resolved.value) === "React.useCallback"
    ? unwrapExpression(context.callArguments(resolved.value)[0] ?? resolved.value)
    : resolved.value;
  return value.type === "function_definition" || value.type === "function_declaration" ? value : null;
}

function ownerCleanupMethods(owner: SyntaxNode, cleanup: string[], callback: FunctionInfo, context: RuleContext): string[] {
  const names = ownerNames(owner, callback, context).map(escapeRegExp).join("|");
  const calledOnOwner = new RegExp(`(?:^|[^A-Za-z0-9_.:])(?:${names})\\s*:\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\(`, "g");
  return [...new Set(cleanup.flatMap((text) => [...text.matchAll(calledOnOwner)].map((match) => match[1]!)))];
}

function ownerReleasedInCleanup(owner: SyntaxNode, cleanup: string[], callback: FunctionInfo, context: RuleContext): boolean {
  const methods = ownerCleanupMethods(owner, cleanup, callback, context);
  const summary = methods.length > 0 ? ownerClass(owner, context) : null;
  return Boolean(summary && methods.some((method) => summary.releasing.includes(method)));
}

// Cleanup also runs the local functions it calls, and functions handed to an owner it releases
function expandCleanupFunctions(functions: SyntaxNode[], callback: FunctionInfo, context: RuleContext): SyntaxNode[] {
  const expanded = [...functions];
  const included = new Set(functions.map((fn) => fn.id));

  for (let index = 0; index < expanded.length && expanded.length < 32; index += 1) {
    for (const call of context.walk(expanded[index]!)) {
      const name = call.type === "function_call" ? call.namedChildren[0] : undefined;
      if (name?.type !== "identifier") continue;
      const fn = localFunctionByName(callback, name.text, context) ?? outerFunction(name, context);
      if (!fn || included.has(fn.id)) continue;
      included.add(fn.id);
      expanded.push(fn);
    }
  }

  if (!callback.body || functions.length === 0) return expanded;

  const texts = expanded.map((fn) => cleanupText(fn));
  for (const call of context.walk(callback.body)) {
    if (call.type !== "function_call" || context.nearestFunction(call) !== callback) continue;
    const owner = methodReceiver(call);
    if (!owner) continue;
    const handed = context.callArguments(call).map((arg) => functionArgument(arg, callback, context)).filter((fn) => fn !== null);
    if (handed.length === 0 || !ownerReleasedInCleanup(owner, texts, callback, context)) continue;
    expanded.push(...handed.filter((fn) => !included.has(fn.id)));
  }

  return expanded;
}

function cleanupFunctions(callback: FunctionInfo, context: RuleContext): SyntaxNode[] {
  if (!callback.body) return [];
  const functions: SyntaxNode[] = [];

  for (const node of context.walk(callback.body)) {
    if (node.type !== "return_statement") continue;
    if (context.nearestFunction(node) !== callback) continue;
    const expressionList = node.namedChildren.find((child) => child.type === "expression_list");
    const returned = functionArgument(expressionList?.namedChildren[0], callback, context);
    if (returned) functions.push(returned);
  }

  return expandCleanupFunctions(functions, callback, context);
}

function taskCallbackNode(call: SyntaxNode, context: RuleContext, callback: FunctionInfo): SyntaxNode | null {
  const args = context.callArguments(call);
  const candidate = args.find((arg) => arg.type === "function_definition");
  if (candidate) return candidate;
  const named = args[0];
  if (named?.type === "identifier") return localFunctionByName(callback, named.text, context);
  return null;
}

function observesFlag(text: string, flag: string): boolean {
  return new RegExp(`(?:\\b(?:if|elseif|while|until|and|or|not)\\s+(?:not\\s+)?${flag}\\b|\\b${flag}\\s*[~=]=)`).test(text);
}

// `live[1]` reads the same slot as a named field would
const nameSlots = (text: string) => text.replace(/\[\s*(\d+)\s*\]/g, "._$1");

function cancellationFlagMatches(taskCallback: SyntaxNode | null, cleanup: string, callback: FunctionInfo, context: RuleContext, refsOnly = false): boolean {
  if (!taskCallback || !callback.body) return false;
  const text = nameSlots(cleanup);
  const beforeTask = refsOnly ? "" : callback.body.text.slice(0, Math.max(0, taskCallback.startIndex - callback.body.startIndex));
  const declarations = [...beforeTask.matchAll(/\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(true|false)\b/g)];

  for (const [, name, initial] of declarations) {
    const escaped = escapeRegExp(name);
    const cancelled = initial === "true" ? "false" : "true";
    if (!new RegExp(`\\b${escaped}\\s*=\\s*${cancelled}\\b`).test(text)) continue;
    if (observesFlag(taskCallback.text, escaped)) return true;
  }

  // A flag or a counter in a ref or a local table, such as `mounted.current = false` or `run.id += 1` in cleanup
  const owner = context.nearestFunction(callback.node);
  const guard = nameSlots(taskCallback.text);
  for (const [, path, flag] of text.matchAll(/(?:^|[^A-Za-z0-9_.:])([A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*(true|false)\b|[+\-]?=(?!=))/g)) {
    const [root, field] = path!.split(".");
    const isLocalTable = new RegExp(`\\blocal\\s+${root}\\s*(?::[^=]+)?=\\s*\\{`).test(beforeTask);
    if (!isLocalTable && !isRefPath(path!, owner, context)) continue;

    const read = `${root}\\s*\\.\\s*${field}`;
    if (flag ? observesFlag(guard, read) : new RegExp(`\\b${read}\\s*[~=]=|[~=]=\\s*${read}\\b`).test(guard)) return true;
  }

  return false;
}

function connectionResource(call: SyntaxNode, variable: string | null, label = "RBXScriptConnection"): Resource {
  return {
    call,
    label,
    variable,
    cleanupMatches(text, name) {
      return Boolean(
        name
          && (disconnects(name).test(text)
            || cleanupIteratesAndDisconnects(text, name)),
      );
    },
  };
}

// `local function listen() return signal:Connect(fn) end` hands each caller a new connection
function returnsConnection(call: SyntaxNode, context: RuleContext): boolean {
  const callee = call.childForFieldName("name");
  if (callee?.type !== "identifier") return false;
  const fn = resolveLocalValue(context, callee)?.value;
  const info = fn && (fn.type === "function_declaration" || fn.type === "function_definition") ? functionInfoForNode(context, fn) : null;
  if (!info?.body) return false;

  const returned = [...context.walk(info.body)]
    .filter((node) => node.type === "return_statement" && context.nearestFunction(node) === info)
    .map((node) => node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0])
    .filter((value) => value && value.type !== "nil");
  return returned.length > 0
    && returned.every((value) => value!.type === "function_call" && /:(?:[Cc]onnect|Once)$/.test(context.getCallPath(value!) ?? ""));
}

function numericTaskDelay(call: SyntaxNode, context: RuleContext): number | null {
  const first = context.callArguments(call)[0]?.text.trim();
  if (!first || !/^-?\d+(?:\.\d+)?$/.test(first)) return null;
  const value = Number(first);
  return Number.isFinite(value) ? value : null;
}

// A task that only destroys or disconnects is itself cleanup, and cancelling it would leave behind what it releases
function isCleanupOnlyTask(callbackNode: SyntaxNode | null, context: RuleContext): boolean {
  if (!callbackNode) return false;
  const info = functionInfoForNode(context, callbackNode);
  if (!info?.body) return false;
  const own = [...context.walk(info.body)].filter((node) => context.nearestFunction(node) === info);
  const calls = own.filter((node) => node.type === "function_call");
  const releases = calls.filter((call) => /:(?:Destroy|[Dd]isconnect)$/.test(context.getCallPath(call) ?? ""));
  if (releases.length === 0) return false;
  const waits = (call: SyntaxNode) => ["task.wait", "wait"].includes(context.resolveCallPath(context.getCallPath(call) ?? ""));
  if (!calls.every((call) => releases.includes(call) || waits(call))) return false;
  return own.every((node) => node.type !== "assignment_statement"
    || node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren.every((value) => value.type === "nil"));
}

function isStatement(node: SyntaxNode): boolean {
  return node.parent?.type === "block" || node.parent?.type === "chunk";
}

// Engine reads whose results are dropped only fill engine caches, such as a fire-and-forget PreloadAsync
function onlyWarmsEngineCaches(taskCallback: SyntaxNode, context: RuleContext): boolean {
  const body = taskCallback.namedChildren.find((child) => child.type === "block");
  if (!body || body.namedChildren.length === 0) return false;

  return body.namedChildren.every((statement) => {
    if (statement.type !== "function_call" || !isStatement(statement)) return false;
    if ([...context.walk(statement)].some((node) => node.type === "function_definition")) return false;
    const path = context.resolveCallPath(context.getCallPath(statement) ?? "");
    const member = finalCallMember(path);
    return (member === "PreloadAsync" || member.startsWith("Get")) && knownYieldReason(path, statement, context) !== null;
  });
}

function taskSeverity(path: string, call: SyntaxNode, yieldPoint: unknown, context: RuleContext): Severity {
  if (path === "task.defer" && !yieldPoint) return "suggestion";
  if (path === "task.delay" && !yieldPoint) {
    const delay = numericTaskDelay(call, context);
    if (delay !== null && delay <= 0.25) return "suggestion";
  }
  return "warning";
}

function cleanupHelp(resources: Resource[], details: string[]): string {
  const labels = new Set(resources.map((resource) => resource.label));
  let action: string;

  if (resources.every((resource) => resource.label.includes("task"))) {
    action = "Cancel the task in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("connection/subscription")) {
    action = "Disconnect it in the effect's cleanup";
  } else if (labels.size === 1 && [...labels][0]?.endsWith(" connection")) {
    action = "Disconnect it in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("RenderStep binding")) {
    action = "Call UnbindFromRenderStep with the same name in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("ContextAction binding")) {
    action = "Call UnbindAction with the same name in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("ContextAction activation binding")) {
    action = "Call UnbindActivate with the same input type in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("React root")) {
    action = "Unmount the root in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("subscription")) {
    action = "Keep the function it returns, and call it in the effect's cleanup";
  } else if ([...labels].every((label) => label === "tween on a shared Instance" || label === "looping tween")) {
    action = "Cancel the tween in the effect's cleanup";
  } else if (labels.size === 1 && labels.has("parented Instance")) {
    action = "Destroy the Instance in the effect's cleanup";
  } else {
    action = "Release them in the effect's cleanup";
  }

  return [...details, action].join(". ");
}

function cleanupFixPreview(resources: Resource[], context: RuleContext): FixPreview | undefined {
  const labels = new Set(resources.map((resource) => resource.label));
  const first = resources[0];
  if (!first) return undefined;

  if (labels.size === 1 && labels.has("RenderStep binding")) {
    const bindingName = context.callArguments(first.call)[0]?.sourceText.trim() ?? '"RenderStepName"';
    return {
      kind: "pattern",
      before: `RunService:BindToRenderStep(${bindingName}, priority, onStep)`,
      after: `RunService:BindToRenderStep(${bindingName}, priority, onStep)

return function()
	RunService:UnbindFromRenderStep(${bindingName})
end`,
      note: "React calls the returned function on unmount and before the effect runs again",
    };
  }

  if ([...labels].every((label) => label.includes("task"))) {
    const path = context.resolveCallPath(context.getCallPath(first.call) ?? "task.delay");
    const taskCall = path === "task.defer"
      ? `task.defer(function()
	doWork()
end)`
      : path === "task.spawn" || path === "coroutine.wrap"
        ? `task.spawn(function()
	doWork()
end)`
        : `task.delay(delaySeconds, function()
	doWork()
end)`;
    return {
      kind: "pattern",
      before: taskCall,
      after: `local thread = ${taskCall}

return function()
	task.cancel(thread)
end`,
    };
  }

  if (labels.size === 1 && labels.has("ContextAction binding")) {
    return {
      kind: "pattern",
      before: `ContextActionService:BindAction(actionName, onAction, false, inputType)`,
      after: `ContextActionService:BindAction(actionName, onAction, false, inputType)

return function()
	ContextActionService:UnbindAction(actionName)
end`,
      note: "React calls the returned function on unmount and before the effect runs again",
    };
  }

  if (labels.size === 1 && labels.has("subscription")) {
    return {
      kind: "pattern",
      before: `store.subscribe(onChanged)`,
      after: `local unsubscribe = store.subscribe(onChanged)

return function()
	unsubscribe()
end`,
    };
  }

  if (labels.size === 1 && labels.has("parented Instance")) {
    return {
      kind: "pattern",
      before: `local copy = template:Clone()
copy.Parent = container`,
      after: `local copy = template:Clone()
copy.Parent = container

return function()
	copy:Destroy()
end`,
    };
  }

  if ([...labels].every((label) => label === "tween on a shared Instance" || label === "looping tween")) {
    return {
      kind: "pattern",
      before: `local tween = TweenService:Create(instance, tweenInfo, goal)
tween:Play()`,
      after: `local tween = TweenService:Create(instance, tweenInfo, goal)
tween:Play()

return function()
	tween:Cancel()
end`,
    };
  }

  if (labels.size === 1 && labels.has("React root")) {
    return {
      kind: "pattern",
      before: `local root = ReactRoblox.createRoot(container)`,
      after: `local root = ReactRoblox.createRoot(container)

return function()
	root:unmount()
end`,
      note: "React calls the returned function on unmount and before the effect runs again",
    };
  }

  return {
    kind: "pattern",
    before: `signal:Connect(onChanged)`,
    after: `local connection = signal:Connect(onChanged)

return function()
	connection:Disconnect()
end`,
    note: "React calls the returned function on unmount and before the effect runs again",
  };
}

const destroys = (body: string, item: string) => cleanupDestroysExpression(body, item);

// Whether the local leaves the effect, so something else may own the Instance. Configuring, parenting or tweening it, or parenting other Instances to it, keeps it here
function instanceEscapes(variable: string, call: SyntaxNode, callback: FunctionInfo, context: RuleContext): boolean {
  if (!callback.body) return true;

  for (const node of context.walk(callback.body)) {
    if (node.type !== "identifier" || node.text !== variable || node.startIndex < call.endIndex || isPropertyName(node)) continue;
    const parent = node.parent;
    if (!parent) continue;
    if ((parent.type === "dot_index_expression" || parent.type === "method_index_expression") && sameNode(parent.namedChildren[0], node)) continue;
    if (parent.type === "variable_list" && parent.parent?.type === "assignment_statement") continue;
    if (parent.type === "arguments") {
      // Method calls hand the Instance to their receiver, which the handoff check judges
      if (parent.parent && methodReceiver(parent.parent)) continue;
      return true;
    }
    if (parent.type === "expression_list" && parent.parent?.type === "assignment_statement") {
      const target = parent.parent.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
      if (target?.type === "dot_index_expression" && target.namedChildren[1]?.text === "Parent") continue;
    }
    if (parent.type === "if_statement" || parent.type === "elseif_statement" || parent.type === "unary_expression") continue;
    if (parent.type === "binary_expression" && parent.children.some((child) => child.type === "==" || child.type === "~=")) continue;
    return true;
  }

  return false;
}

// `humanoid` in `local humanoid = rig:FindFirstChildOfClass("Humanoid")` lives inside `rig`
function insideCreatedInstance(expression: string, callback: FunctionInfo, context: RuleContext): boolean {
  let root = expression.match(/^([A-Za-z_][A-Za-z0-9_]*)(?=$|[.:[])/)?.[1];

  for (let depth = 0; root && depth < 4; depth += 1) {
    if (createdInstanceBefore(root, callback.node.endIndex, callback, context)) return true;
    const name: string = root;
    const declaration = [...context.walk(callback.body ?? callback.node)].find((node) =>
      node.type === "variable_declaration" && declarationNames(node).length === 1 && declarationNames(node)[0] === name);
    const initializer = declaration && declarationExpressions(declaration)[0];
    root = initializer?.text.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[.:]/)?.[1];
  }

  return false;
}

// An Instance the effect destroys from its own delayed task is released even if the effect stops first
function destroyedByOwnTask(variable: string, callback: FunctionInfo, context: RuleContext): boolean {
  if (!callback.body) return false;

  return [...context.walk(callback.body)].some((node) => {
    if (node.type !== "function_call" || context.nearestFunction(node) !== callback) return false;
    const path = context.resolveCallPath(context.getCallPath(node) ?? "");
    if (path !== "task.delay" && path !== "task.defer") return false;
    const args = context.callArguments(node);
    if (args.some((arg) => arg.text.replace(/\s+/g, "") === `${variable}.Destroy`) && args.at(-1)?.text.trim() === variable) return true;
    const taskCallback = taskCallbackNode(node, context, callback);
    return Boolean(taskCallback && cleanupDestroysExpression(taskCallback.text, variable));
  });
}

function localTween(name: string | undefined, before: SyntaxNode, callback: FunctionInfo, context: RuleContext): boolean {
  if (!name || !callback.body) return false;
  return [...context.walk(callback.body)].some((node) => {
    if (node.type !== "variable_declaration" || node.startIndex >= before.startIndex) return false;
    const value = declarationExpressions(node)[declarationNames(node).indexOf(name)];
    const receiver = value?.type === "function_call" && /:Create$/.test(context.getCallPath(value) ?? "") ? methodReceiver(value) : null;
    return Boolean(receiver && serviceName(receiver, context) === "TweenService");
  });
}

// An Instance the effect destroys itself, straight away or once its sound or tween ends, needs no cleanup
function destroysItself(variable: string, callback: FunctionInfo, context: RuleContext): boolean {
  if (!callback.body) return false;
  if (destroyedByOwnTask(variable, callback, context)) return true;

  return [...context.walk(callback.body)].some((node) => {
    if (node.type !== "function_call" || context.nearestFunction(node) !== callback) return false;
    const path = context.getCallPath(node) ?? "";
    if (path === `${variable}:Destroy`) return sameNode(node.parent, callback.body);

    const signal = path.match(/^([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z]+:(?:Connect|Once)$/)?.[1];
    if (!signal || (signal !== variable && !localTween(signal, node, callback, context))) return false;
    const handler = taskCallbackNode(node, context, callback);
    return Boolean(handler && cleanupDestroysExpression(handler.text, variable));
  });
}

// The camera, services and what lives under them are shared with code outside the component
function sharedInstanceName(node: SyntaxNode | undefined, context: RuleContext, depth = 0): string | null {
  if (!node || depth > 4) return null;
  const expression = unwrapExpression(node);
  const text = expression.text.replace(/\s+/g, "");
  if (serviceName(expression, context)) return text;
  if (/^(?:workspace|game\.Workspace)(?:\.CurrentCamera)?$/.test(text) || /^game\.(?:Lighting|Workspace)$/.test(text)) return text;

  if (expression.type === "identifier") {
    const value = resolveLocalValue(context, expression);
    return value && value.returnIndex === 0 && !sameNode(value.value, expression) && sharedInstanceName(value.value, context, depth + 1) ? text : null;
  }
  if (expression.type === "dot_index_expression") return sharedInstanceName(expression.namedChildren[0], context, depth + 1) ? text : null;
  return null;
}

// `TweenInfo.new(time, style, direction, repeatCount)` with a negative repeat count never finishes
function repeatsForever(info: SyntaxNode | undefined, context: RuleContext): boolean {
  if (!info) return false;
  const value = unwrapExpression(resolveLocalValue(context, info)?.value ?? info);
  if (value.type !== "function_call" || context.getCallPath(value) !== "TweenInfo.new") return false;
  const count = context.callArguments(value)[3]?.text.replace(/\s+/g, "");
  return Boolean(count && /^-\d+(?:\.\d+)?$/.test(count) && Number(count) < 0);
}

// The component's host Instances in refs and the Instances it makes go away with it
function ownInstance(node: SyntaxNode, callback: FunctionInfo, context: RuleContext): boolean {
  const value = unwrapExpression(resolveLocalValue(context, node)?.value ?? node);
  const ref = value.text.replace(/\s+/g, "").match(/^([A-Za-z_][A-Za-z0-9_]*\.current)(?:$|[.[:])/)?.[1];
  if (ref && isRefPath(ref, context.nearestFunction(callback.node), context)) return true;
  return [...context.walk(value)].some((candidate) => {
    if (candidate.type !== "function_call") return false;
    const path = context.resolveCallPath(context.getCallPath(candidate) ?? "");
    return path === "Instance.new" || /:Clone$/.test(path);
  });
}

function tweenResource(call: SyntaxNode, variable: string | null, context: RuleContext, callback: FunctionInfo): Resource | null {
  const [targetNode, info] = context.callArguments(call);
  const shared = sharedInstanceName(targetNode, context);
  // A tween that repeats forever never lets go of an Instance the component does not own
  const looping = !shared && Boolean(targetNode && repeatsForever(info, context) && !ownInstance(targetNode, callback, context));
  if (!shared && !looping) return null;
  const target = shared ?? targetNode!.text.replace(/\s+/g, "");

  const chained = call.parent?.type === "method_index_expression" && call.parent.namedChildren[1]?.text === "Play";
  const local = variable && /^[A-Za-z_][A-Za-z0-9_]*$/.test(variable) ? variable : null;
  const played = chained || Boolean(local && new RegExp(`(?:^|[^A-Za-z0-9_.:])${escapeRegExp(local)}\\s*:\\s*Play\\s*\\(`).test(callback.body?.text ?? ""));
  if (!played) return null;

  // A tween kept in a ref and cancelled before the next one starts, as `tweenRef.current:Cancel()`, is owned by the component
  const owner = context.nearestFunction(callback.node);
  const stored = local && callback.body?.text.match(new RegExp(`([A-Za-z_][A-Za-z0-9_]*\\.current)\\s*=\\s*${escapeRegExp(local)}\\b`))?.[1];
  if (stored && isRefPath(stored, owner, context) && cancelsTween(owner?.body?.text ?? "", stored)) return null;

  return {
    call,
    label: looping ? "looping tween" : "tween on a shared Instance",
    variable: local,
    detail: looping
      ? `The tween never stops changing ${target}`
      : `The tween keeps changing ${target} after the component unmounts`,
    severity: looping ? "warning" : "suggestion",
    cleanupMatches(text, name) {
      return Boolean(name && (cancelsTween(text, name) || cleanupIteratesAndReleases(text, name, cancelsTween)));
    },
  };
}

function cancelsTween(text: string, name: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_.:])${escapeRegExp(name)}\\s*:\\s*(?:Cancel|Pause|Destroy)\\s*\\(`).test(text);
}

// React's binding subscribe hands back the disconnect function of the signal behind the binding
const KNOWN_SUBSCRIPTIONS = new Set(["React.__subscribeToBinding"]);

/** Calls that return a function undoing them, as read from the code of the function they call */
function isSubscriptionCall(call: SyntaxNode, context: RuleContext): boolean {
  if (KNOWN_SUBSCRIPTIONS.has(context.resolveCallPath(context.getCallPath(call) ?? ""))) return true;

  const callee = call.namedChildren[0];
  const [object, member] = callee?.type === "dot_index_expression" || callee?.type === "method_index_expression" ? callee.namedChildren : [callee, undefined];
  if (object?.type !== "identifier") return false;

  return readClass(object, context)?.subscriptions?.includes(member?.text ?? "") ?? false;
}

function subscriptionResource(call: SyntaxNode, variable: string | null): Resource {
  return {
    call,
    label: "subscription",
    variable,
    returnsCleanup: true,
    cleanupMatches(text, name) {
      return Boolean(name && (cleanupCallsDisposer(text, name)
        || cleanupIteratesAndReleases(text, name, (body, item) => cleanupCallsDisposer(body, item))));
    },
  };
}

function effectDependencies(callback: FunctionInfo, context: RuleContext): SyntaxNode | null {
  const call = callback.node.parent?.type === "arguments" ? callback.node.parent.parent : null;
  return call ? context.callArguments(call).at(-1) ?? null : null;
}

function runsOnce(callback: FunctionInfo, context: RuleContext): boolean {
  const dependencies = effectDependencies(callback, context);
  return dependencies?.type === "table_constructor" && dependencies.namedChildren.length === 0;
}

// `local model, part = build()` hands out parts of one thing, so destroying one of them releases the others
function declaredWith(name: string, callback: FunctionInfo, context: RuleContext): string[] {
  const declaration = [...context.walk(callback.body ?? callback.node)].find((node) =>
    node.type === "variable_declaration" && declarationNames(node).includes(name) && declarationExpressions(node).length === 1);
  return declaration ? declarationNames(declaration).filter((other) => other !== name) : [];
}

function instanceResource(call: SyntaxNode, variable: string | null, context: RuleContext, callback: FunctionInfo): Resource | null {
  const path = context.resolveCallPath(context.getCallPath(call) ?? "");
  const created = path === "Instance.new" ? context.callArguments(call)[1]?.text.trim() : undefined;
  // `fx.sound` when a local table made in the effect holds it
  const holder = variable?.match(/^([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z_][A-Za-z0-9_]*$/)?.[1];
  const slot = holder && [...context.walk(callback.body ?? callback.node)].some((node) => node.type === "variable_declaration" && declarationNames(node).includes(holder)) ? holder : null;
  const local = variable && (slot || /^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) ? variable : null;
  if (variable && !local) return null;

  const bodyText = callback.body?.text ?? "";
  const assigned = local
    ? bodyText.match(new RegExp(`(?:^|[^A-Za-z0-9_.:])${escapeRegExp(local)}\\s*\\.\\s*Parent\\s*=\\s*([^\\n;]+)`))?.[1]?.trim()
    : undefined;
  const parent = created && created !== "nil" ? created : assigned;
  if (!parent || parent === "nil") return null;

  // A child of an Instance the effect made goes away with it, so only the outermost one is checked
  if (insideCreatedInstance(parent, callback, context)) return null;
  if (local && destroysItself(local, callback, context)) return null;
  if (local && instanceEscapes(slot ?? local, call, callback, context)) return null;
  if (local && new RegExp(`:\\s*AddItem\\s*\\(\\s*${escapeRegExp(local)}\\b`).test(bodyText)) return null;

  // React destroys the component's own host Instances on unmount, so a run-once effect may leave its children to that
  const root = parent.match(/^([A-Za-z_][A-Za-z0-9_]*)\.current$/)?.[1];
  if (root && context.model.refVariables.has(root) && runsOnce(callback, context)) return null;

  return {
    call,
    label: "parented Instance",
    variable: local,
    cleanupMatches(text, name) {
      if (name && (cleanupDestroysExpression(text, name) || cleanupIteratesAndReleases(text, name, destroys))) return true;
      if (slot && cleanupIteratesAndReleases(text, slot, destroys)) return true;
      if (name && new RegExp(`(?:^|[^A-Za-z0-9_.:])${escapeRegExp(name)}\\s*\\.\\s*Parent\\s*=\\s*nil\\b`).test(text)) return true;
      return [parent, ...declaredWith(parent, callback, context).flatMap((other) => [other, ...pathsHolding(other, callback.node, callback, context)])]
        .some((path) => cleanupDestroysExpression(text, path));
    },
  };
}

function classifyResource(call: SyntaxNode, context: RuleContext, callback: FunctionInfo): Resource | null {
  const rawPath = context.getCallPath(call) ?? "";
  const path = context.resolveCallPath(rawPath);
  const variable = assignedVariableName(call, callback, context);
  const finalMember = path.split(/[.:]/).at(-1) ?? path;

  if (/:(?:[Cc]onnect|Once)$/.test(rawPath)) {
    const ownerExpression = connectionOwnerExpression(rawPath);
    // Waiting one frame is as short as deferring the work
    const nextFrame = /:Once$/.test(rawPath) && /\.(?:Heartbeat|RenderStepped|Stepped|PreRender|PreAnimation|PreSimulation|PostSimulation):Once$/.test(path);
    const ownerIsInstance = isProvenInstanceExpression(ownerExpression, call, context, callback);
    const destroyableOwners =
      ownerIsInstance && ownerExpression
        ? [ownerExpression, ...parentedInstanceAncestors(ownerExpression, call, context, callback)]
        : [];
    if (destroyableOwners.some((owner) => destroysItself(owner, callback, context))) return null;
    // An object the effect makes and destroys itself owns its signals, whatever its class
    const madeHere = ownerExpression && [...context.walk(callback.body ?? callback.node)].some((node) =>
      node.type === "variable_declaration" && node.endIndex <= call.startIndex
        && declarationNames(node).includes(ownerExpression)
        && declarationExpressions(node).some((expression) => unwrapExpression(expression).type === "function_call"));
    const ownerPaths = [...new Set([...destroyableOwners, ...(madeHere ? [ownerExpression] : [])])]
      .flatMap((owner) => [owner, ...pathsHolding(owner, call, callback, context)]);
    // A signal from a function of the project can hand out connections of its own kind
    const customSignal = /\)$/.test(rawPath.replace(/:(?:[Cc]onnect|Once)$/, "")) && !/:Get[A-Za-z]+Signal\s*\([^()]*\):(?:[Cc]onnect|Once)$/.test(rawPath);
    const tween = rawPath.match(/^([A-Za-z_][A-Za-z0-9_]*)\.Completed:/)?.[1];
    const ownsTween = localTween(tween, call, callback, context);
    return {
      call,
      label: "connection/subscription",
      variable,
      ...(nextFrame ? { severity: "suggestion" as const } : {}),
      cleanupMatches(text, name) {
        if (name && disconnects(name).test(text)) return true;
        if (name && cleanupIteratesAndDisconnects(text, name)) return true;
        // Custom Signal/Iris-style Connect APIs may return a disposer function instead of RBXScriptConnection.
        if (name && cleanupCallsDisposer(text, name)) return true;
        if (name && customSignal && cleanupDestroysExpression(text, name)) return true;
        // A cancelled tween fires Completed once more and never again
        return (ownsTween && cancelsTween(text, tween!)) || ownerPaths.some((owner) => cleanupDestroysExpression(text, owner));
      },
    };
  }

  if (isSubscriptionCall(call, context)) return subscriptionResource(call, variable);
  if (returnsConnection(call, context)) return connectionResource(call, variable, "connection/subscription");

  if (CONNECTION_RETURNING_METHODS.has(finalMember)) {
    return connectionResource(call, variable, `${finalMember} connection`);
  }

  if (/BindToRenderStep$/.test(rawPath)) {
    const bindingName = context.callArguments(call)[0]?.text.trim();
    return {
      call,
      label: "RenderStep binding",
      variable,
      cleanupMatches(text) {
        if (!/UnbindFromRenderStep\s*\(/.test(text)) return false;
        if (!bindingName) return true;
        return new RegExp(`UnbindFromRenderStep\\s*\\(\\s*${escapeRegExp(bindingName)}\\s*\\)`).test(text);
      },
    };
  }

  if (/:BindAction(?:AtPriority)?$/.test(rawPath)) {
    const actionName = context.callArguments(call)[0]?.text.trim();
    return {
      call,
      label: "ContextAction binding",
      variable,
      cleanupMatches(text) {
        if (/:UnbindAllActions\s*\(/.test(text)) return true;
        if (!/:UnbindAction\s*\(/.test(text)) return false;
        if (!actionName) return true;
        return new RegExp(`:UnbindAction\\s*\\(\\s*${escapeRegExp(actionName)}\\s*\\)`).test(text);
      },
    };
  }

  if (/:BindActivate$/.test(rawPath)) {
    const inputType = context.callArguments(call)[0]?.text.trim();
    return {
      call,
      label: "ContextAction activation binding",
      variable,
      cleanupMatches(text) {
        if (!/:UnbindActivate\s*\(/.test(text)) return false;
        if (!inputType) return true;
        return new RegExp(`:UnbindActivate\\s*\\(\\s*${escapeRegExp(inputType)}(?:\\s*,|\\s*\\))`).test(text);
      },
    };
  }

  if (path === "ReactRoblox.createRoot") {
    return {
      call,
      label: "React root",
      variable,
      cleanupMatches(text, name) {
        return Boolean(name && new RegExp(`\\b${escapeRegExp(name)}\\s*:\\s*unmount\\s*\\(`, "i").test(text));
      },
    };
  }

  if (path === "Instance.new" || /:Clone$/.test(rawPath)) return instanceResource(call, variable, context, callback);
  if (finalMember === "Create" && serviceName(methodReceiver(call) ?? undefined, context) === "TweenService") return tweenResource(call, variable, context, callback);

  // `coroutine.wrap(fn)()` starts the thread right away, as `task.spawn(fn)` does
  const startedCoroutine = path === "coroutine.wrap" && sameNode(call.parent?.childForFieldName("name"), call);
  if (path === "task.delay" || path === "task.defer" || path === "task.spawn" || startedCoroutine) {
    const taskCallback = taskCallbackNode(call, context, callback);
    if (taskCallback && onlyWarmsEngineCaches(taskCallback, context)) return null;
    if (isCleanupOnlyTask(taskCallback, context)) return null;
    const yieldPoint = taskCallback ? functionYieldPoint(taskCallback, context) : null;
    const outlivesEffect = (path !== "task.spawn" && !startedCoroutine) || Boolean(yieldPoint);
    if (!outlivesEffect) return null;

    return {
      call,
      label: path === "task.spawn" || startedCoroutine ? "yielding spawned task" : path === "task.defer" ? "deferred task" : "delayed task",
      detail: yieldPoint ? `The task keeps running after the effect because it yields at ${yieldPoint.reason}` : "The task runs after the effect has finished",
      severity: taskSeverity(path, call, yieldPoint, context),
      variable,
      cleanupMatches(text, name) {
        if (name && (cancelsThread(text, name) || cleanupIteratesAndReleases(text, name, cancelsThread))) return true;
        return cancellationFlagMatches(taskCallback, text, callback, context);
      },
      stopsWithComponent: (text) => runsOnce(callback, context) && cancellationFlagMatches(taskCallback, text, callback, context, true),
    };
  }

  return null;
}

// Starts from the returned call so the example matches what the effect actually does
function returnedResourcePreview(resources: Resource[], context: RuleContext): FixPreview | undefined {
  const cleanup = cleanupFixPreview(resources, context);
  if (!cleanup) return undefined;

  const acquired = cleanup.before.split("\n");
  acquired[0] = `return ${acquired[0].replace(/^local\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, "")}`;

  return {
    ...cleanup,
    before: acquired.join("\n"),
  };
}

// What an expression like `ready and subscribe(update) or nil` can evaluate to
function possibleResults(expression: SyntaxNode): SyntaxNode[] {
  const value = unwrapExpression(expression);
  if (value.type === "if_expression") {
    return value.namedChildren.slice(1).flatMap((branch) =>
      possibleResults(["elseif_clause", "else_clause"].includes(branch.type) ? branch.namedChildren.at(-1)! : branch));
  }
  const joined = value.type === "binary_expression" && value.children.some((child) => child.type === "and" || child.type === "or");
  return joined ? value.namedChildren.flatMap(possibleResults) : [value];
}

function returnedResources(callback: FunctionInfo, resources: Resource[], context: RuleContext): Resource[] {
  if (!callback.body) return [];

  const returned = new Set<Resource>();

  for (const node of context.walk(callback.body)) {
    if (node.type !== "return_statement" || context.nearestFunction(node) !== callback) continue;

    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    if (!value) continue;

    for (const result of possibleResults(value)) {
      for (const resource of resources) {
        if (result.id === resource.call.id || (result.type === "identifier" && result.text === resource.variable)) returned.add(resource);
      }
    }
  }

  return [...returned];
}

function createdInstanceBefore(expression: string, before: number, fn: FunctionInfo, context: RuleContext): boolean {
  for (let current: FunctionInfo | null = fn; current; current = context.nearestFunction(current.node)) {
    if (bodyDeclaresInstanceBefore(current.body, before, expression, context)) return true;
    if (current.isComponent || current.isHook) break;
  }
  return false;
}

// Work scheduled from a task the cleanup cancels looks covered, but cancelling only stops the outer task if it has not run yet
function insideCancelledTask(candidate: SyntaxNode, callback: FunctionInfo, cleanup: string[], context: RuleContext): boolean {
  for (let current = candidate.parent; current && !sameNode(current, callback.node); current = current.parent) {
    if (current.type !== "function_definition" || current.parent?.type !== "arguments") continue;
    const outer = current.parent.parent;
    if (!outer || context.nearestFunction(outer) !== callback) continue;
    const path = context.resolveCallPath(context.getCallPath(outer) ?? "");
    if (path !== "task.delay" && path !== "task.spawn" && path !== "task.defer") continue;
    const thread = assignedVariableName(outer, callback, context);
    if (thread && cleanup.some((text) => cancelsThread(text, thread))) return true;
  }
  return false;
}

// Results a nested function drops on the floor, which no cleanup can reach afterwards
function droppedResources(callback: FunctionInfo, cleanupNodes: SyntaxNode[], cleanup: string[], context: RuleContext): Resource[] {
  const dropped: Resource[] = [];

  for (const candidate of context.walk(callback.node)) {
    if (candidate.type !== "function_call" || !isStatement(candidate)) continue;
    const nested = context.nearestFunction(candidate);
    if (!nested || nested === callback) continue;
    if (cleanupNodes.some((node) => node.startIndex <= candidate.startIndex && candidate.endIndex <= node.endIndex)) continue;

    const rawPath = context.getCallPath(candidate) ?? "";
    const path = context.resolveCallPath(rawPath);

    if (/:[Cc]onnect$/.test(rawPath)) {
      // Destroying an Instance the nested code made is what releases its connections
      const owner = connectionOwnerExpression(rawPath);
      if (owner && createdInstanceBefore(owner, candidate.startIndex, nested, context)) continue;
      dropped.push(connectionResource(candidate, null, "connection/subscription"));
      continue;
    }

    if (isSubscriptionCall(candidate, context)) {
      dropped.push(subscriptionResource(candidate, null));
      continue;
    }

    if (path !== "task.delay" && path !== "task.spawn") continue;
    if (!insideCancelledTask(candidate, callback, cleanup, context)) continue;
    const resource = classifyResource(candidate, context, nested);
    const taskCallback = taskCallbackNode(candidate, context, nested);
    if (resource && !cleanup.some((text) => cancellationFlagMatches(taskCallback, text, callback, context))) dropped.push(resource);
  }

  return dropped;
}

function highestSeverity(resources: Resource[]): Severity {
  const rank: Record<Severity, number> = { suggestion: 0, warning: 1, error: 2 };
  return resources.reduce<Severity>(
    (highest, resource) => rank[resource.severity ?? "warning"] > rank[highest] ? resource.severity ?? "warning" : highest,
    "suggestion",
  );
}

function droppedFinding(dropped: Resource[]): DiagnosticInput {
  const labels = [...new Set(dropped.map((resource) => resource.label))];
  const tasksOnly = dropped.every((resource) => resource.label.includes("task"));
  const severity = highestSeverity(dropped);
  const highlights = dropped.map((resource) => callNameNode(resource.call));

  return {
    node: highlights[0]!,
    highlights,
    severity,
    message: `Effect cleanup cannot reach the ${labels.join(", ")} made in this nested function`,
    help: tasksOnly
      ? "Store the thread where the effect's cleanup can cancel it"
      : "Store the connection where the effect's cleanup can disconnect it, such as in a Maid",
  };
}

interface InstanceHolder {
  /** How the component reads the Instance, such as `model` or `modelRef.current` */
  path: string;
  /** The name that would let it leave the component */
  name: string;
  kind: "state" | "ref";
}

function holderOf(value: SyntaxNode, owner: FunctionInfo, context: RuleContext): InstanceHolder | null {
  const parent = value.parent;
  if (parent?.type === "arguments" && parent.namedChildren.length === 1 && parent.parent) {
    const setter = parent.parent.namedChildren[0];
    const binding = setter?.type === "identifier"
      ? context.model.stateBindings.find((candidate) => candidate.owner === owner && candidate.setterName === setter.text)
      : undefined;
    return binding ? { path: binding.valueName, name: binding.valueName, kind: "state" } : null;
  }

  if (parent?.type === "expression_list" && parent.parent?.type === "assignment_statement" && parent.namedChildren.length === 1) {
    const target = parent.parent.namedChildren.find((child) => child.type === "variable_list")?.namedChildren;
    const path = target?.length === 1 ? target[0]!.text.replace(/\s+/g, "") : "";
    const ref = path.match(/^([A-Za-z_][A-Za-z0-9_]*)\.current$/)?.[1];
    return ref && isRefPath(path, owner, context) ? { path, name: ref, kind: "ref" } : null;
  }

  return null;
}

// Where the effect puts a new Instance, directly or through the local that holds it
function instanceHolder(call: SyntaxNode, callback: FunctionInfo, owner: FunctionInfo, context: RuleContext): InstanceHolder | null {
  const direct = holderOf(call, owner, context);
  if (direct) return direct;

  const local = assignedVariableName(call, context.nearestFunction(call) ?? callback, context);
  if (!local || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(local) || !callback.body) return null;

  for (const node of context.walk(callback.body)) {
    if (node.type !== "identifier" || node.text !== local || node.startIndex <= call.endIndex) continue;
    const holder = holderOf(node, owner, context);
    if (holder) return holder;
  }
  return null;
}

// Whether the held Instance can leave the component, through its returns, props or calls
function holderEscapes(holder: InstanceHolder, owner: FunctionInfo, context: RuleContext): boolean {
  for (const node of context.walk(owner.node)) {
    if (node.type !== "identifier" || node.text !== holder.name || isPropertyName(node)) continue;
    const expression = holder.kind === "ref" && node.parent?.type === "dot_index_expression" && node.parent.namedChildren[1]?.text === "current"
      ? node.parent
      : node;
    const parent = expression.parent;
    if (!parent) continue;

    if (parent.type === "field") {
      const table = parent.parent;
      const call = table?.parent?.type === "arguments" ? table.parent.parent : null;
      if (call && sameNode(context.callArguments(call).at(-1), table) && /^React\.use/.test(context.resolveCallPath(context.getCallPath(call) ?? ""))) continue;
      return true;
    }
    if (parent.type === "arguments") {
      const call = parent.parent;
      if (call && methodReceiver(call) && isServiceExpression(methodReceiver(call)!, context)) continue;
      return true;
    }
    if (parent.type === "expression_list" && parent.parent?.type === "return_statement") return true;
    if (holder.kind === "ref" && expression === node && parent.type !== "variable_list") return true;
  }
  return false;
}

// A clone kept in state or a ref outlives the effect that made it, so the component must destroy it wherever it parents it
function heldInstanceFindings(effects: EffectCallback[], context: RuleContext): DiagnosticInput[] {
  const findings: DiagnosticInput[] = [];

  for (const { call: effect, callback } of effects) {
    const owner = context.nearestFunction(effect);
    if (!owner?.body) continue;
    const ownerText = owner.body.text;

    for (const call of context.walk(callback.node)) {
      if (call.type !== "function_call") continue;
      const rawPath = context.getCallPath(call) ?? "";
      if (context.resolveCallPath(rawPath) !== "Instance.new" && !/:Clone$/.test(rawPath)) continue;
      if (context.callArguments(call).length > 1) continue;

      const holder = instanceHolder(call, callback, owner, context);
      if (!holder) continue;

      const escaped = escapeRegExp(holder.path).replace(/\\\./g, "\\s*\\.\\s*");
      const parented = new RegExp(`(?:^|[^A-Za-z0-9_.:])${escaped}\\s*\\.\\s*Parent\\s*=\\s*(?!nil\\b)`).test(ownerText);
      const destroyed = new RegExp(`(?:^|[^A-Za-z0-9_.:])${escaped}\\s*:\\s*Destroy\\s*\\(|:\\s*AddItem\\s*\\(\\s*${escaped}\\b`).test(ownerText);
      if (!parented || destroyed || holderEscapes(holder, owner, context)) continue;
      const local = assignedVariableName(call, context.nearestFunction(call) ?? callback, context);
      if (local && cleanupDestroysExpression(callback.node.text, local)) continue;

      findings.push({
        node: callNameNode(call),
        severity: "warning",
        message: `Effect keeps a new Instance in ${holder.kind === "state" ? `state as ${holder.path}` : holder.path} and the component parents it, but nothing destroys it`,
        help: `Destroy ${holder.path} in the cleanup of the effect that parents it`,
      });
    }
  }

  return findings;
}

function serviceName(node: SyntaxNode | undefined, context: RuleContext): string | null {
  if (!node) return null;
  const value = resolveLocalValue(context, node)?.value ?? node;
  return value.text.trim().match(/^game\s*:\s*GetService\s*\(\s*["']([A-Za-z]+)["']\s*\)$/)?.[1] ?? null;
}

interface Toggle {
  node: SyntaxNode;
  setting: string;
  restored: RegExp;
}

// Engine settings shared by the whole client, which stay changed after unmount unless cleanup puts them back
function globalToggle(node: SyntaxNode, context: RuleContext): Toggle | null {
  if (node.type === "function_call" && node.namedChildren[0]?.type === "method_index_expression") {
    const [receiver, method] = node.namedChildren[0].namedChildren;
    const service = serviceName(receiver, context);

    if (service === "GamepadService" && method?.text === "EnableGamepadCursor") {
      return { node: callNameNode(node), setting: "the gamepad cursor", restored: /:\s*DisableGamepadCursor\s*\(/ };
    }
    const coreGui = context.callArguments(node)[0]?.text.trim();
    if (service === "StarterGui" && method?.text === "SetCoreGuiEnabled" && coreGui) {
      return {
        node: callNameNode(node),
        setting: `whether ${coreGui} is shown`,
        restored: new RegExp(`:\\s*SetCoreGuiEnabled\\s*\\(\\s*(?:${escapeRegExp(coreGui)}|Enum\\.CoreGuiType\\.All)\\s*,`),
      };
    }
  }

  if (node.type === "dot_index_expression" && node.parent?.type === "variable_list" && node.parent.parent?.type === "assignment_statement") {
    const [object, field] = node.namedChildren;
    if (serviceName(object, context) === "UserInputService" && (field?.text === "MouseBehavior" || field?.text === "MouseIconEnabled")) {
      return { node, setting: `UserInputService.${field.text}`, restored: new RegExp(`\\.\\s*${field.text}\\s*=`) };
    }
  }

  return null;
}

function toggleFindings(callback: FunctionInfo, cleanupNodes: SyntaxNode[], cleanup: string[], context: RuleContext): DiagnosticInput[] {
  const findings: DiagnosticInput[] = [];

  for (const node of context.walk(callback.node)) {
    if (node.type !== "function_call" && node.type !== "dot_index_expression") continue;
    if (cleanupNodes.some((fn) => fn.startIndex <= node.startIndex && node.endIndex <= fn.endIndex)) continue;
    const toggle = globalToggle(node, context);
    if (!toggle || cleanup.some((text) => toggle.restored.test(text))) continue;

    findings.push({
      node: toggle.node,
      severity: "suggestion",
      message: `Effect changes ${toggle.setting} but its cleanup never changes it back`,
      help: "Change the setting back in the effect's cleanup",
    });
  }

  return findings;
}

function blockOf(node: SyntaxNode): SyntaxNode | undefined {
  return node.namedChildren.find((child) => child.type === "block");
}

// Whether every way through the statement ends in a return or an error
function alwaysExits(statement: SyntaxNode, context: RuleContext): boolean {
  if (statement.type === "return_statement") return true;
  if (statement.type === "function_call") return context.getCallPath(statement) === "error";
  if (statement.type === "do_statement") return blockExits(blockOf(statement), context);
  if (statement.type !== "if_statement") return false;
  const branches = statement.namedChildren.filter((child) => child.type === "elseif_statement" || child.type === "else_statement");
  if (!branches.some((branch) => branch.type === "else_statement")) return false;
  return [statement, ...branches].every((branch) => blockExits(blockOf(branch), context));
}

function blockExits(block: SyntaxNode | undefined, context: RuleContext): boolean {
  return Boolean(block?.namedChildren.some((statement) => alwaysExits(statement, context)));
}

interface ExitPaths {
  returns: SyntaxNode[];
  fallsThrough: boolean;
}

// The returns the effect can reach after `node` runs, and whether it can also end without one
function exitsAfter(node: SyntaxNode, callback: FunctionInfo, context: RuleContext): ExitPaths | null {
  const returns: SyntaxNode[] = [];
  const collect = (statement: SyntaxNode) => {
    for (const candidate of context.walk(statement)) {
      if (candidate.type === "return_statement" && context.nearestFunction(candidate) === callback) returns.push(candidate);
    }
  };

  let statement = node;
  while (statement.parent && statement.parent.type !== "block") statement = statement.parent;

  for (let block = statement.parent; block;) {
    const siblings = block.namedChildren;
    for (const sibling of siblings.slice(siblings.findIndex((child) => sameNode(child, statement)) + 1)) {
      collect(sibling);
      if (alwaysExits(sibling, context)) return { returns, fallsThrough: false };
    }
    if (sameNode(block, callback.body)) return { returns, fallsThrough: true };

    let container = block.parent;
    if (container?.type === "elseif_statement" || container?.type === "else_statement") container = container.parent;
    if (!container || container.parent?.type !== "block") return null;
    // A loop body can run again from its start
    if (container.type === "while_statement" || container.type === "repeat_statement" || container.type === "for_statement") collect(container);
    statement = container;
    block = container.parent;
  }

  return null;
}

// Conditions of the if and elseif branches around the node, inside the effect
function branchConditions(node: SyntaxNode, callback: FunctionInfo): SyntaxNode[] {
  const conditions: SyntaxNode[] = [];
  for (let current = node.parent; current && !sameNode(current, callback.node); current = current.parent) {
    if (current.type !== "block") continue;
    const branch = current.parent;
    if (branch?.type !== "if_statement" && branch?.type !== "elseif_statement") continue;
    const condition = branch.childForFieldName("condition");
    if (condition) conditions.push(condition);
  }
  return conditions;
}

function returnedFunction(returnStatement: SyntaxNode, callback: FunctionInfo, context: RuleContext): SyntaxNode | null {
  return functionArgument(returnStatement.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0], callback, context);
}

// A resource only some returned cleanups release, while the effect can also end some other way without releasing it
function releasedOnSomePaths(
  resource: Resource,
  names: (string | null)[],
  callback: FunctionInfo,
  cleanupNodes: SyntaxNode[],
  context: RuleContext,
): boolean {
  if (!callback.body) return false;
  const paths = exitsAfter(resource.call, callback, context);
  if (!paths) return false;

  const releases = (texts: string[]) => names.some((name) => texts.some((text) => resource.cleanupMatches(text, name, resource.call)));
  const releasing = paths.returns.filter((statement) => {
    const fn = returnedFunction(statement, callback, context);
    return fn && releases(expandCleanupFunctions([fn], callback, context).map((cleanup) => cleanupText(cleanup)));
  });
  if (releasing.length === 0) return false;
  if (!paths.fallsThrough && releasing.length === paths.returns.length) return false;

  // `if connection then return cleanup end` only skips the cleanup when there is nothing to release
  const created = new Set(branchConditions(resource.call, callback).map((condition) => condition.text));
  const variable = resource.variable && /^[A-Za-z_][A-Za-z0-9_]*$/.test(resource.variable) ? new RegExp(`\\b${escapeRegExp(resource.variable)}\\b`) : null;
  const guarded = releasing.some((statement) => branchConditions(statement, callback)
    .some((condition) => created.has(condition.text) || variable?.test(condition.text)));
  if (guarded) return false;

  // Released somewhere outside its returned cleanups, such as before an early return or from its own handler
  return !releases([cleanupText(callback.body, cleanupNodes)]);
}

interface EffectCallback {
  call: SyntaxNode;
  callback: FunctionInfo;
}

function effectCallbacks(context: RuleContext): EffectCallback[] {
  const effects: EffectCallback[] = [];

  for (const call of context.findCalls()) {
    const path = context.resolveCallPath(context.getCallPath(call) ?? "");
    if (path === "React.useEffect" || path === "React.useLayoutEffect") {
      const callback = functionInfoForNode(context, firstFunctionArgument(context, call));
      if (callback) effects.push({ call, callback });
      continue;
    }

    // Custom hooks that hand a callback to React as an effect
    if (path.startsWith("React.") || !/^use[A-Z0-9_]/.test(path.split(/[.:]/).at(-1) ?? "")) continue;
    const args = context.callArguments(call);
    for (const index of calledHookSummary(call, context)?.effectCallbacks ?? []) {
      const callback = args[index]?.type === "function_definition" ? functionInfoForNode(context, args[index]) : null;
      if (callback) effects.push({ call, callback });
    }
  }

  return effects;
}

// Other paths a local is stored in, such as `threads[]` after `table.insert(threads, thread)` or `ref.current` after `ref.current = thread`
function pathsHolding(variable: string | null, after: SyntaxNode, callback: FunctionInfo, context: RuleContext): string[] {
  if (!callback.body || !variable || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) return [];

  const paths: string[] = [];
  for (const node of context.walk(callback.body)) {
    if (node.type !== "identifier" || node.text !== variable || node.startIndex < after.startIndex) continue;
    if (context.nearestFunction(node) !== callback || !["arguments", "expression_list", "field"].includes(node.parent?.type ?? "")) continue;
    const path = assignedVariableName(node, callback, context);
    if (path && path !== variable) paths.push(path);
  }

  return paths;
}

function isRefPath(path: string, owner: FunctionInfo | null, context: RuleContext): boolean {
  const root = path.match(/^([A-Za-z_][A-Za-z0-9_]*)\.current(?:$|[.[])/)?.[1];
  if (!root || !owner) return false;
  return context.model.refVariablesByFunction.get(owner.node.id)?.has(root) ?? context.model.refVariables.has(root);
}

export const effectNeedsCleanup: RuleDefinition = {
  id: "react-luau/effect-needs-cleanup",
  category: "Effects",
  severity: "warning",
  description: "Effects that create owned resources or outliving tasks should return matching cleanup",

  guidance: {
    explanation: "React does not stop what an effect starts. It keeps running after the component unmounts, and each time the effect runs again it starts another one, so old handlers keep firing next to the new ones",
    help: "Return a function from the effect that undoes it",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const effects = effectCallbacks(context);
    const cleanupNodesByEffect = new Map(effects.map((effect) => [effect.callback, cleanupFunctions(effect.callback, context)]));
    const cleanupByEffect = new Map([...cleanupNodesByEffect].map(([callback, nodes]) => [callback, nodes.map((node) => cleanupText(node))]));

    for (const { call, callback } of effects) {
      const callbackNode = callback.node;
      const cleanup = cleanupByEffect.get(callback)!;
      diagnostics.push(...toggleFindings(callback, cleanupNodesByEffect.get(callback)!, cleanup, context));
      const dropped = droppedResources(callback, cleanupNodesByEffect.get(callback)!, cleanup, context);
      if (dropped.length > 0) diagnostics.push(droppedFinding(dropped));
      const owner = context.nearestFunction(call);
      const missing: Resource[] = [];
      const partial: Resource[] = [];

      for (const candidate of context.walk(callbackNode)) {
        if (candidate.type !== "function_call") continue;
        if (context.nearestFunction(candidate) !== callback) continue;
        const resource = classifyResource(candidate, context, callback);
        if (!resource) continue;

        const names = [resource.variable, ...pathsHolding(resource.variable, resource.call, callback, context)];
        const released = (texts: string[], name: string | null) => texts.some((text) => resource.cleanupMatches(text, name, resource.call));
        if (names.some((name) => released(cleanup, name))) {
          if (releasedOnSomePaths(resource, names, callback, cleanupNodesByEffect.get(callback)!, context)) partial.push(resource);
          continue;
        }

        // A resource kept in a ref can be released by the cleanup of another effect in the same component
        const refHeld = names.filter((name) => name !== null && isRefPath(name, owner, context));
        const siblings = effects.filter((effect) => effect.callback !== callback && context.nearestFunction(effect.call) === owner);
        // An effect that runs once can leave a Maid the component keeps to the cleanup of another one
        const ownerCleanup = runsOnce(callback, context) ? [cleanup, ...siblings.map((effect) => cleanupByEffect.get(effect.callback)!)].flat() : cleanup;
        if (refHeld.some((name) => siblings.some((effect) => released(cleanupByEffect.get(effect.callback)!, name)))) continue;
        if (siblings.some((effect) => cleanupByEffect.get(effect.callback)!.some((text) => resource.stopsWithComponent?.(text)))) continue;

        const handed = handedTo(resource, callback, context);
        if (handed) {
          const finding = ownedResourceFinding(resource, handed, ownerCleanup, callback, context);
          if (finding) diagnostics.push(finding);
          continue;
        }

        const receiver = classReceiver(candidate, context);
        if (!receiver || ownedResourceFinding(resource, receiver, ownerCleanup, callback, context)) missing.push(resource);
      }

      if (partial.length > 0) {
        const labels = [...new Set(partial.map((resource) => resource.label))];
        const highlights = partial.map((resource) => callNameNode(resource.call));
        diagnostics.push({
          node: highlights[0]!,
          highlights,
          severity: highestSeverity(partial),
          message: `Effect only cleans up its ${labels.join(", ")} on some paths`,
          help: "Return the cleanup on every path",
        });
      }

      const allReturned = returnedResources(callback, missing, context);
      const returned = allReturned.filter((resource) => !resource.returnsCleanup);
      missing.splice(0, missing.length, ...missing.filter((resource) => returned.includes(resource) || !allReturned.includes(resource)));
      if (missing.length === 0) continue;

      if (returned.length > 0) {
        const returnedLabels = [...new Set(returned.map((resource) => resource.label))];

        diagnostics.push({
          node: callNameNode(returned[0].call),
          highlights: returned.map((resource) => callNameNode(resource.call)),
          severity: "error" as const,
          message: `Effect returns a ${returnedLabels.join(", ")} instead of a cleanup function`,
          help: "Return a function that releases it",
          fixPreview: returnedResourcePreview(returned, context),
        });

        if (returned.length === missing.length) continue;
        missing.splice(0, missing.length, ...missing.filter((resource) => !returned.includes(resource)));
      }

      const labels = [...new Set(missing.map((resource) => resource.label))];
      const details = [...new Set(missing.map((resource) => resource.detail).filter((detail): detail is string => Boolean(detail)))];
      const severity = highestSeverity(missing);
      const highlights = missing.map((resource) => callNameNode(resource.call));
      diagnostics.push({
        node: highlights[0],
        highlights,
        severity,
        message: `Effect creates ${labels.join(", ")} without cleaning it up`,
        help: cleanupHelp(missing, details),
        fixPreview: cleanupFixPreview(missing, context),
      });
    }

    diagnostics.push(...heldInstanceFindings(effects, context));
    return diagnostics;
  },
};
