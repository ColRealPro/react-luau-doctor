import { isHighFrequencyRunServiceCall, isHighFrequencyRunServiceExpression } from "../roblox-semantics";
import type { SyntaxNode } from "../syntax";
import type {
  BindingReturnSummary,
  BindingValue,
  FunctionInfo,
  ProjectModel,
  RuleContext,
  SourceEffectModuleSummary,
  SourceFile,
} from "../types";
import { createRuleContext } from "./context";
import { reactApiPath, resolveLocalFunction, resolveLocalValue, unwrapExpression } from "./local-values";
import { buildReactModel } from "./react-model";
import { normalizeExpressionText, sameNode } from "./walk";

/** What a hook from another module returns at a position, or a reference to settle later */
export type RequiredBindingValue = (callee: SyntaxNode, position: number) => BindingValue;

const HOOK_NAME = /^use[A-Z0-9_]/;

const THREAD_STARTERS = new Set(["task.spawn", "task.defer", "coroutine.wrap", "coroutine.create", "spawn"]);

// Waits at or under this many seconds resume on the next frame or close to it
const FRAME_WAIT_SECONDS = 1 / 30;

function isFunctionNode(node: SyntaxNode): boolean {
  return node.type === "function_definition" || node.type === "function_declaration";
}

function constantSeconds(node: SyntaxNode): number | null {
  const match = normalizeExpressionText(node.text).match(/^(\d+(?:\.\d+)?|\.\d+)(?:\/(\d+(?:\.\d+)?))?$/);

  if (!match) return null;

  const value = Number(match[1]) / (match[2] ? Number(match[2]) : 1);

  return Number.isFinite(value) ? value : null;
}

function isFrameWait(call: SyntaxNode, context: RuleContext): boolean {
  const name = call.childForFieldName("name");

  if (name?.type === "method_index_expression" && name.namedChildren.at(-1)?.text === "Wait") {
    const receiver = name.namedChildren[0];
    return Boolean(receiver && isHighFrequencyRunServiceExpression(receiver, context));
  }

  const path = context.getCallPath(call);

  if (path !== "task.wait" && path !== "wait") return false;

  const args = context.callArguments(call);

  if (args.length === 0) return true;

  const seconds = args.length === 1 ? constantSeconds(args[0]) : null;

  return seconds !== null && seconds <= FRAME_WAIT_SECONDS;
}

/** A `while` or `repeat` loop in a spawned thread around `node` that waits about one frame per pass */
export function perFrameLoop(node: SyntaxNode, context: RuleContext): SyntaxNode | null {
  const owner = context.nearestFunction(node);
  const thread = owner?.node.parent?.type === "arguments" ? owner.node.parent.parent : null;

  if (!owner || thread?.type !== "function_call" || !THREAD_STARTERS.has(context.getCallPath(thread) ?? "")) return null;

  for (let current = node.parent; current && !sameNode(current, owner.node); current = current.parent) {
    if (current.type !== "while_statement" && current.type !== "repeat_statement") continue;

    for (const candidate of context.walk(current)) {
      if (candidate.type === "function_call" && context.nearestFunction(candidate) === owner && isFrameWait(candidate, context))
        return current;
    }
  }

  return null;
}

/** The function passed to a RunService frame event or render step around `node` */
export function frameCallback(node: SyntaxNode, context: RuleContext): SyntaxNode | null {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type !== "function_definition") continue;

    const call = current.parent?.type === "arguments" ? current.parent.parent : null;

    if (call?.type === "function_call" && isHighFrequencyRunServiceCall(call, context)) return current;
  }

  return null;
}

/** Whether the setter of the binding created by `factory` runs every frame */
function setterRunsEveryFrame(context: RuleContext, factory: SyntaxNode): boolean {
  const scope = context.nearestFunction(factory)?.body ?? context.root;

  for (const call of context.walk(scope)) {
    if (call.type !== "function_call") continue;

    const name = call.childForFieldName("name");
    if (name?.type !== "identifier") continue;

    const setter = resolveLocalValue(context, name);

    if (setter?.returnIndex === 1 && setter.value.id === factory.id && (frameCallback(call, context) || perFrameLoop(call, context)))
      return true;
  }

  return false;
}

function frameOrBinding(values: BindingValue[]): BindingValue {
  return values.includes("frame") ? "frame" : "binding";
}

/** Whether `expression` holds a binding, and whether one updated every frame drives it */
export function bindingValue(
  context: RuleContext,
  expression: SyntaxNode,
  required: RequiredBindingValue,
  following = new Set<number>(),
): BindingValue {
  const resolved = resolveLocalValue(context, expression);

  if (!resolved) return null;

  const value = unwrapExpression(resolved.value);
  const position = resolved.returnIndex;

  if (value.type !== "function_call" || following.has(value.id)) return null;

  following.add(value.id);

  try {
    const api = reactApiPath(context, value);

    if (api === "React.useBinding" || api === "React.createBinding")
      return position === 0 ? (setterRunsEveryFrame(context, value) ? "frame" : "binding") : null;

    if (api === "React.joinBindings") {
      if (position !== 0) return null;

      const table = context.callArguments(value)[0];
      const entries = table?.type === "table_constructor"
        ? table.namedChildren.flatMap((field) => {
            const entry = field.type === "field" ? field.childForFieldName("value") : null;
            return entry ? [bindingValue(context, entry, required, following)] : [];
          })
        : [];

      return frameOrBinding(entries);
    }

    const name = value.childForFieldName("name");

    if (name?.type === "method_index_expression") {
      const receiver = name.namedChildren[0];
      return name.namedChildren.at(-1)?.text === "map" && receiver && position === 0
        ? bindingValue(context, receiver, required, following)
        : null;
    }

    if (!name || (name.type !== "identifier" && name.type !== "dot_index_expression")) return null;

    const local = resolveLocalFunction(context, name);

    if (local) return summarizeBindingReturn(context, local, required, following)?.positions[position] ?? null;

    return required(name, position);
  } finally {
    following.delete(value.id);
  }
}

function agreeing(values: BindingValue[]): BindingValue {
  const [first] = values;
  if (first == null) return null;

  const text = JSON.stringify(first);
  return values.every((value) => JSON.stringify(value) === text) ? first : null;
}

function* ownReturns(node: SyntaxNode): Iterable<SyntaxNode> {
  for (const child of node.namedChildren) {
    if (child.type === "return_statement") yield child;
    else if (!isFunctionNode(child)) yield* ownReturns(child);
  }
}

/** Which values a function returns are bindings, read from its source */
export function summarizeBindingReturn(
  context: RuleContext,
  fn: FunctionInfo,
  required: RequiredBindingValue,
  following = new Set<number>(),
): BindingReturnSummary | null {
  if (!fn.body || following.has(fn.node.id)) return null;

  following.add(fn.node.id);

  try {
    const returns = [...ownReturns(fn.body)]
      .map((node) => node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [])
      .filter((values) => values.length > 0);

    if (returns.length === 0) return null;

    const positions = returns.map((values) => values.map((value) => bindingValue(context, value, required, following)));
    const count = Math.max(...positions.map((values) => values.length));

    return { positions: Array.from({ length: count }, (_, index) => agreeing(positions.map((values) => values[index] ?? null))) };
  } finally {
    following.delete(fn.node.id);
  }
}

function requiredModuleOf(context: RuleContext, node: SyntaxNode): SyntaxNode | null {
  const resolved = resolveLocalValue(context, node);
  const value = resolved?.returnIndex === 0 ? unwrapExpression(resolved.value) : null;

  return value?.type === "function_call" && context.getCallPath(value) === "require"
    ? (context.callArguments(value)[0] ?? null)
    : null;
}

/** Splits a hook callee into the required module that holds it and the member read from it */
export function requiredCallee(context: RuleContext, callee: SyntaxNode): { target: SyntaxNode; member?: string } | null {
  const direct = requiredModuleOf(context, callee);
  if (direct) return { target: direct };

  const resolved = resolveLocalValue(context, callee);
  const value = resolved?.returnIndex === 0 ? unwrapExpression(resolved.value) : unwrapExpression(callee);

  if (value.type !== "dot_index_expression") return null;

  const base = value.namedChildren[0];
  const member = value.childForFieldName("field")?.text;
  const target = base && requiredModuleOf(context, base);

  return target && member ? { target, member } : null;
}

const EMPTY_PROJECT = {} as ProjectModel;

function exportedValue(root: SyntaxNode): SyntaxNode | null {
  for (const node of [...root.namedChildren].reverse()) {
    if (node.type !== "return_statement") continue;
    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    return value ? unwrapExpression(value) : null;
  }
  return null;
}

/** Bindings returned by a module's exported hook, and modules re-exported as fields of its table */
export function exportedBindingReturn(
  root: SyntaxNode,
  source: string,
  imports: Map<string, string>,
  resolveRequire: (target: string) => string | null,
): BindingReturnSummary | undefined {
  const exported = exportedValue(root);
  if (!exported) return undefined;

  if (exported.type === "table_constructor") {
    const memberModules: Record<string, string> = {};

    for (const field of exported.namedChildren) {
      const name = field.type === "field" ? field.childForFieldName("name") : null;
      const value = field.type === "field" ? field.childForFieldName("value") : null;
      if (name?.type !== "identifier" || !value) continue;

      const node = unwrapExpression(value);
      const required = node.type === "function_call" && /^require$/.test(node.childForFieldName("name")?.text ?? "")
        ? node.childForFieldName("arguments")?.namedChildren[0]
        : null;
      const module = required ? resolveRequire(required.text) : node.type === "identifier" ? imports.get(node.text) : null;

      if (module) memberModules[name.text] = module;
    }

    return Object.keys(memberModules).length > 0 ? { positions: [], memberModules } : undefined;
  }

  const named = exported.type === "identifier" ? exported.text : null;
  if (named ? !HOOK_NAME.test(named) : !isFunctionNode(exported)) return undefined;

  // Skip building a model for modules that cannot return a binding
  if (!/\b(?:useBinding|createBinding|joinBindings)\b|:\s*map\s*\(/.test(source) && !(named && /\buse[A-Z0-9_]\w*\s*\(/.test(source)))
    return undefined;

  const model = buildReactModel(root);
  const hook = named ? model.functions.find((candidate) => candidate.name === named) : model.functionByNode.get(exported.id);
  if (!hook) return undefined;

  const context = createRuleContext({ root, model, source, relativePath: "", absolutePath: "", project: EMPTY_PROJECT } as unknown as SourceFile);

  const summary = summarizeBindingReturn(context, hook, (callee, position) => {
    const reference = requiredCallee(context, callee);
    const module = reference && resolveRequire(reference.target.text);

    if (!module) return null;

    return reference.member ? { module, member: reference.member, position } : { module, position };
  });

  return summary?.positions.some((value) => value !== null) ? summary : undefined;
}

/** Replaces references to other modules once every module has its summary */
export function settleBindingReturns(summaries: Map<string, SourceEffectModuleSummary>): void {
  const settle = (value: BindingValue | undefined, seen: Set<string>): BindingValue => {
    if (!value || typeof value === "string") return value ?? null;

    const key = `${value.module}:${value.member ?? ""}:${value.position}`;
    if (seen.has(key)) return null;
    seen.add(key);

    const target = summaries.get(value.module)?.bindingReturn;
    if (!value.member) return settle(target?.positions[value.position], seen);

    const module = target?.memberModules?.[value.member];
    return module ? settle({ module, position: value.position }, seen) : null;
  };

  const settled = new Map<string, BindingReturnSummary>();

  for (const [id, summary] of summaries) {
    const bindingReturn = summary.bindingReturn;
    if (!bindingReturn) continue;

    const members = Object.fromEntries(Object.entries(bindingReturn.memberModules ?? {}).flatMap(([name, module]) => {
      const positions = summaries.get(module)?.bindingReturn?.positions ?? [];
      const values = positions.map((_, position) => settle({ module, position }, new Set()));
      return values.some((value) => value !== null) ? [[name, values]] : [];
    }));

    settled.set(id, {
      positions: bindingReturn.positions.map((value) => settle(value, new Set())),
      ...(Object.keys(members).length > 0 ? { members } : {}),
    });
  }

  for (const [id, bindingReturn] of settled) summaries.get(id)!.bindingReturn = bindingReturn;
}

/** Whether `expression` is a binding, following custom hooks into their source */
export function bindingValueInFile(
  context: RuleContext,
  expression: SyntaxNode,
  resolveRequired: (target: SyntaxNode) => SourceEffectModuleSummary | null,
): BindingValue {
  return bindingValue(context, expression, (callee, position) => {
    const reference = requiredCallee(context, callee);
    const summary = reference && resolveRequired(reference.target);
    if (!reference || !summary?.bindingReturn) return null;

    const value = reference.member
      ? summary.bindingReturn.members?.[reference.member]?.[position]
      : summary.bindingReturn.positions[position];

    return typeof value === "string" ? value : null;
  });
}
