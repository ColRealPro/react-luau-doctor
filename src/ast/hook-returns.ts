import type { SyntaxNode } from "../syntax";
import type { FunctionInfo, HookReturnSummary, HookValue, ReactModel, SourceEffectModuleSummary } from "../types";
import { capturedNames, loopBindingNames } from "./captures";
import { unwrapExpression } from "./local-values";
import { buildReactModel } from "./react-model";
import { nodeKey, variableListTargets, walk } from "./walk";

/** What a required hook's result is, for hooks that return another hook's result */
export type RequiredHookValue = (callee: SyntaxNode, position: number) => HookValue;

const HOOK_NAME = /^use[A-Z0-9_]/;

function isFunctionNode(node: SyntaxNode): boolean {
  return node.type === "function_definition" || node.type === "function_declaration";
}

function* ownNodes(node: SyntaxNode): Iterable<SyntaxNode> {
  for (const child of node.namedChildren) {
    yield child;
    if (!isFunctionNode(child)) yield* ownNodes(child);
  }
}

function declarationParts(statement: SyntaxNode): { targets: SyntaxNode[]; values: SyntaxNode[] } {
  const assignment = statement.namedChildren.find((child) => child.type === "assignment_statement");
  const list = assignment ?? statement;

  return {
    targets: variableListTargets(list.namedChildren.find((child) => child.type === "variable_list")),
    values: assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [],
  };
}

// Every name the hook binds at any depth, so nothing inside it passes for module scope
function declaredNames(hook: FunctionInfo, body: SyntaxNode): Set<string> {
  const names = new Set(hook.parameters);

  for (const node of ownNodes(body)) {
    if (node.type === "function_declaration") {
      const name = node.childForFieldName("name")?.text;
      if (name) names.add(name);
    } else if (node.type === "variable_declaration") {
      for (const target of declarationParts(node).targets) names.add(target.text);
    } else if (node.type === "for_statement") {
      for (const name of loopBindingNames(node)) names.add(name);
    }
  }

  return names;
}

interface Declaration {
  value: SyntaxNode;
  position: number;
}

function topLevelDeclarations(body: SyntaxNode): Map<string, Declaration> {
  const declarations = new Map<string, Declaration>();

  for (const statement of body.namedChildren) {
    if (statement.type === "function_declaration") {
      const name = statement.childForFieldName("name")?.text;
      if (name) declarations.set(name, { value: statement, position: 0 });
    } else if (statement.type === "variable_declaration") {
      const { targets, values } = declarationParts(statement);

      targets.forEach((target, index) => {
        const last = values.length - 1;
        // `local a, b = useFoo()` spreads the last call over the remaining names
        const value = values[Math.min(index, last)];
        if (value) declarations.set(target.text, { value: unwrapExpression(value), position: Math.max(0, index - last) });
      });
    }
  }

  return declarations;
}

function writtenNames(body: SyntaxNode): { reassigned: Set<string>; mutated: Set<string> } {
  const reassigned = new Set<string>();
  const mutated = new Set<string>();

  for (const node of walk(body)) {
    if (node.type !== "assignment_statement" && node.type !== "update_statement") continue;
    if (node.parent?.type === "variable_declaration") continue;

    for (const target of node.namedChildren.find((child) => child.type === "variable_list")?.namedChildren ?? []) {
      if (target.type === "identifier") {
        reassigned.add(target.text);
        continue;
      }

      let root = target;
      while (root.type !== "identifier" && root.namedChildren[0]) root = root.namedChildren[0];
      mutated.add(root.text);
    }
  }

  return { reassigned, mutated };
}

function agreeing(values: Array<HookValue | undefined>): HookValue {
  const [first] = values;
  if (first == null) return null;

  const text = JSON.stringify(first);
  return values.every((value) => JSON.stringify(value) === text) ? first : null;
}

/** What the hook's own source proves about each returned value */
export function summarizeHookReturn(
  hook: FunctionInfo,
  model: ReactModel,
  requiredHookValue: RequiredHookValue,
  following = new Set<FunctionInfo>(),
): HookReturnSummary | null {
  const body = hook.body;
  if (!body) return null;

  following.add(hook);

  const stable = model.stableVariablesByFunction.get(nodeKey(hook.node)) ?? new Set<string>();
  const refs = model.refVariablesByFunction.get(nodeKey(hook.node)) ?? new Set<string>();
  const external = model.externalMutableVariablesByFunction.get(nodeKey(hook.node)) ?? new Set<string>();
  const declared = declaredNames(hook, body);
  const declarations = topLevelDeclarations(body);
  const { reassigned, mutated } = writtenNames(body);

  const callValue = (call: SyntaxNode, position: number): HookValue => {
    if (model.stableHookCalls.has(nodeKey(call))) return "stable";

    const callee = call.childForFieldName("name");
    if (callee?.type === "dot_index_expression") {
      const table = callee.namedChildren[0];
      const member = callee.childForFieldName("field")?.text ?? "";
      const outside = table?.type === "identifier" && !declared.has(table.text);
      return outside && HOOK_NAME.test(member) ? requiredHookValue(callee, position) : null;
    }
    if (callee?.type !== "identifier" || declared.has(callee.text) || !HOOK_NAME.test(callee.text)) return null;

    const local = model.functions.find((candidate) => candidate.name === callee.text);
    if (!local) return requiredHookValue(callee, position);
    if (following.has(local)) return null;

    return summarizeHookReturn(local, model, requiredHookValue, following)?.positions[position] ?? null;
  };

  const nameValue = (name: string, visiting: Set<string>): HookValue => {
    if (!declared.has(name)) return "stable";
    if (reassigned.has(name)) return null;
    if (stable.has(name)) return "stable";
    if (visiting.has(name)) return "stable";

    const declaration = declarations.get(name);
    if (!declaration) return null;

    visiting.add(name);
    const { value, position } = declaration;

    if (value.type === "function_call") return callValue(value, position);
    if (value.type === "identifier") return nameValue(value.text, visiting);
    return isFunctionNode(value) || value.type === "table_constructor" || value.type === "dot_index_expression"
      ? expressionValue(value, visiting)
      : null;
  };

  // A memo built once keeps its members, while ref.current and engine object properties change under it
  const memberValue = (node: SyntaxNode): HookValue => {
    let root = node;
    while (root.type === "dot_index_expression" && root.namedChildren[0]) root = unwrapExpression(root.namedChildren[0]);
    if (root.type !== "identifier") return null;

    const name = root.text;
    if (!declared.has(name)) return "stable";
    if (reassigned.has(name) || mutated.has(name) || refs.has(name) || external.has(name)) return null;

    const value = declarations.get(name)?.value;
    return value?.type === "function_call" && model.stableHookCalls.has(nodeKey(value)) ? "stable" : null;
  };

  // Like React's rule, a function that captures nothing reactive behaves the same from any
  // render, so an old copy is safe even though every render builds a new one
  const expressionValue = (expression: SyntaxNode, visiting = new Set<string>()): HookValue => {
    const node = unwrapExpression(expression);

    if (isFunctionNode(node)) {
      const captures = [...capturedNames(node)].filter((name) => declared.has(name));
      return captures.every((name) => nameValue(name, visiting) === "stable") ? "stable" : "fresh";
    }

    if (node.type === "table_constructor") {
      const entries = node.namedChildren.filter((child) => child.type === "field");
      return entries.every((entry) => {
        const value = entry.childForFieldName("value");
        return value && expressionValue(value, visiting) === "stable";
      }) ? "stable" : "fresh";
    }

    if (node.type === "function_call") return callValue(node, 0);
    if (node.type === "dot_index_expression") return memberValue(node);
    return node.type === "identifier" ? nameValue(node.text, visiting) : null;
  };

  const returnedFields = (expression: SyntaxNode | undefined): Record<string, HookValue> => {
    if (!expression) return {};

    const node = unwrapExpression(expression);
    const isOwnTable = node.type === "identifier" && !reassigned.has(node.text) && !mutated.has(node.text);
    const table = isOwnTable ? declarations.get(node.text)?.value : node;
    if (table?.type !== "table_constructor") return {};

    return Object.fromEntries(table.namedChildren.flatMap((entry) => {
      const name = entry.type === "field" ? entry.childForFieldName("name") : null;
      const value = entry.type === "field" ? entry.childForFieldName("value") : null;
      return name?.type === "identifier" && value ? [[name.text, expressionValue(value)]] : [];
    }));
  };

  const returns = [...ownNodes(body)]
    .filter((node) => node.type === "return_statement")
    .map((node) => node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? []);

  if (returns.length === 0) return null;

  const positions = returns.map((values) => values.map((value) => expressionValue(value)));
  const fields = returns.map((values) => returnedFields(values[0]));
  const positionCount = Math.max(...positions.map((values) => values.length));
  const fieldNames = new Set(fields.flatMap((entry) => Object.keys(entry)));

  return {
    positions: Array.from({ length: positionCount }, (_, index) => agreeing(positions.map((values) => values[index]))),
    fields: Object.fromEntries([...fieldNames].flatMap((name) => {
      const value = agreeing(fields.map((entry) => entry[name]));
      return value ? [[name, value]] : [];
    })),
  };
}

/** Resolves a require target written in a module to the id of a scanned module */
export type RequireResolver = (target: string) => string | null;

function requireTarget(node: SyntaxNode): SyntaxNode | null {
  const value = unwrapExpression(node);
  if (value.type !== "function_call" || value.childForFieldName("name")?.text !== "require") return null;
  return value.childForFieldName("arguments")?.namedChildren[0] ?? null;
}

// `return { useFoo = require(...) }` or a local table filled the same way
function returnedHookFields(root: SyntaxNode, declarations: Map<string, Declaration>): Map<string, SyntaxNode> {
  const fields = new Map<string, SyntaxNode>();
  const returned = [...root.namedChildren].reverse().find((node) => node.type === "return_statement");
  const value = returned?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
  if (!value) return fields;

  const node = unwrapExpression(value);
  const name = node.type === "identifier" ? node.text : null;
  const table = name ? declarations.get(name)?.value : node;
  if (table?.type !== "table_constructor") return fields;

  for (const entry of table.namedChildren) {
    const key = entry.type === "field" ? entry.childForFieldName("name") : null;
    const field = entry.type === "field" ? entry.childForFieldName("value") : null;
    if (key?.type === "identifier" && field && HOOK_NAME.test(key.text)) fields.set(key.text, field);
  }

  if (!name) return fields;

  for (const statement of root.namedChildren) {
    if (statement.type !== "assignment_statement") continue;
    const target = statement.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
    const field = statement.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    const member = target?.type === "dot_index_expression" ? target.childForFieldName("field")?.text : null;
    if (member && field && HOOK_NAME.test(member) && target?.namedChildren[0]?.text === name) fields.set(member, field);
  }

  return fields;
}

export function exportedHookReturn(
  root: SyntaxNode,
  exportName: string | null,
  imports: Map<string, string>,
  resolveRequire: RequireResolver = () => null,
): HookReturnSummary | undefined {
  const model = buildReactModel(root);
  const declarations = topLevelDeclarations(root);
  const requiredHookValue: RequiredHookValue = (callee, position) => {
    const alias = callee.type === "identifier" ? declarations.get(callee.text)?.value : undefined;
    const target = alias?.type === "dot_index_expression" ? alias : callee;

    if (target.type === "dot_index_expression") {
      const module = imports.get(target.namedChildren[0]?.text ?? "");
      const member = target.childForFieldName("field")?.text;
      return module && member ? { module, position, member } : null;
    }

    const module = imports.get(callee.text);
    return module ? { module, position } : null;
  };

  if (exportName && HOOK_NAME.test(exportName)) {
    const hook = model.functions.find((candidate) => candidate.name === exportName);
    return hook ? summarizeHookReturn(hook, model, requiredHookValue) ?? undefined : undefined;
  }

  const members: Record<string, HookReturnSummary | string> = {};

  for (const [name, value] of returnedHookFields(root, declarations)) {
    const target = requireTarget(value);
    const node = unwrapExpression(value);
    const local = node.type === "identifier" ? model.functions.find((candidate) => candidate.name === node.text) : undefined;
    const member = target
      ? resolveRequire(target.text)
      : node.type === "identifier" && imports.get(node.text)
        ? imports.get(node.text)
        : local && summarizeHookReturn(local, model, requiredHookValue);
    if (member) members[name] = member;
  }

  return Object.keys(members).length > 0 ? { positions: [], fields: {}, members } : undefined;
}

/** Replaces references to other hooks once every module has its summary */
export function settleHookReturns(summaries: Map<string, SourceEffectModuleSummary>): void {
  const settle = (value: HookValue | undefined, seen: Set<string>): HookValue => {
    if (!value || typeof value === "string") return value ?? null;

    const key = `${value.module}:${value.member ?? ""}:${value.position}`;
    if (seen.has(key)) return null;
    seen.add(key);

    const hook = summaries.get(value.module)?.hookReturn;
    const member = value.member === undefined ? hook : hook?.members?.[value.member];
    const target = typeof member === "string" ? summaries.get(member)?.hookReturn : member;
    return settle(target?.positions[value.position], seen);
  };

  const settleSummary = ({ positions, fields }: HookReturnSummary): HookReturnSummary => ({
    positions: positions.map((value) => settle(value, new Set())),
    fields: Object.fromEntries(Object.entries(fields).flatMap(([name, value]) => {
      const settled = settle(value, new Set());
      return settled ? [[name, settled]] : [];
    })),
  });

  for (const summary of summaries.values()) {
    if (!summary.hookReturn) continue;

    const { members } = summary.hookReturn;
    summary.hookReturn = { ...settleSummary(summary.hookReturn), ...(members ? { members } : {}) };
  }

  // Members point at hooks settled above, and a member that is itself a table of hooks is not one
  for (const summary of summaries.values()) {
    const members = summary.hookReturn?.members;
    if (!members) continue;

    summary.hookReturn = {
      ...summary.hookReturn!,
      members: Object.fromEntries(Object.entries(members).flatMap(([name, member]) => {
        const hook = typeof member === "string" ? summaries.get(member)?.hookReturn : settleSummary(member);
        return hook && hook.positions.length > 0 ? [[name, { positions: hook.positions, fields: hook.fields }]] : [];
      })),
    };
  }
}
