import type { SyntaxNode } from "../syntax";
import type { CleanupClassSummary } from "../types";
import { unwrapExpression } from "./local-values";
import { isPropertyName, loopBindingNames } from "./captures";
import { parameterBindingNames, sameNode, variableListTargets } from "./walk";

export interface ModuleCleanupClass {
  summary: CleanupClassSummary | null;
  /** The argument of the require a module only re-exports */
  forward: string | null;
}

// Roblox's own release methods for connections and Instances, and Luau's for threads
const RELEASING_METHODS = new Set(["Disconnect", "Destroy"]);
const RELEASING_FUNCTIONS = new Set(["task.cancel", "coroutine.close"]);
// These run their first argument, so `pcall(task.cancel, thread)` releases like a direct call
const CALLING_WRAPPERS = new Set(["pcall", "xpcall", "task.spawn", "task.defer"]);

function calleeOf(call: SyntaxNode): SyntaxNode | undefined {
  const callee = call.namedChildren[0];
  return callee && unwrapExpression(callee);
}

function argumentsOf(call: SyntaxNode): SyntaxNode[] {
  return call.namedChildren.find((child) => child.type === "arguments")?.namedChildren ?? [];
}

function bodyOf(fn: SyntaxNode): SyntaxNode | undefined {
  return fn.namedChildren.find((child) => child.type === "block");
}

function isFunction(node: SyntaxNode): boolean {
  return node.type === "function_definition" || node.type === "function_declaration";
}

// Code in nested functions runs later or not at all, so only the function's own statements count
function* ownNodes(node: SyntaxNode): Generator<SyntaxNode> {
  for (const child of node.namedChildren) {
    if (isFunction(child)) continue;
    yield child;
    yield* ownNodes(child);
  }
}

function mentions(node: SyntaxNode | undefined, names: Set<string>): boolean {
  if (!node || names.size === 0) return false;
  if (node.type === "identifier" || node.type === "vararg_expression") return names.has(node.text);
  return node.namedChildren.some((child) => !isFunction(child) && mentions(child, names));
}

function isNil(node: SyntaxNode | undefined, nils: Set<string>): boolean {
  const expression = node && unwrapExpression(node);
  return expression?.type === "nil" || (expression?.type === "identifier" && nils.has(expression.text));
}

// Whether a condition holds while the named values are nil, or undefined when it depends on anything else
function truthWhenNil(node: SyntaxNode | undefined, nils: Set<string>): boolean | undefined {
  if (!node) return undefined;
  const expression = unwrapExpression(node);
  if (expression.type === "nil" || expression.type === "false") return false;
  if (expression.type === "true") return true;
  if (expression.type === "identifier") return nils.has(expression.text) ? false : undefined;

  const operator = expression.children.find((child) => ["not", "and", "or", "==", "~="].includes(child.type))?.type;
  const [left, right] = expression.namedChildren;

  if (expression.type === "unary_expression" && operator === "not") {
    const operand = truthWhenNil(left, nils);
    return operand === undefined ? undefined : !operand;
  }

  if (expression.type !== "binary_expression") return undefined;
  if (operator === "==" || operator === "~=") return isNil(left, nils) && isNil(right, nils) ? operator === "==" : undefined;

  const leftTruth = truthWhenNil(left, nils);
  const rightTruth = truthWhenNil(right, nils);
  if (operator === "and") return leftTruth === false || rightTruth === false ? false : leftTruth && rightTruth;
  if (operator === "or") return leftTruth === true || rightTruth === true ? true : leftTruth === false && rightTruth === false ? false : undefined;

  return undefined;
}

// The code that runs when no arguments are passed. A branch that depends on an argument in a way Doctor
// cannot settle is left out, since only the caller decides whether it runs
function* runningNodes(node: SyntaxNode, arguments_: Set<string>, nils: Set<string>): Generator<SyntaxNode> {
  for (const child of node.namedChildren) {
    if (isFunction(child)) continue;

    if (child.type === "if_statement") {
      yield* takenBranches(child, arguments_, nils);
      continue;
    }

    const condition = child.type === "while_statement" || child.type === "for_statement" ? child.namedChildren[0] : undefined;
    const truth = truthWhenNil(condition, nils);
    if (condition && (truth === false || (truth === undefined && mentions(condition, arguments_)))) continue;

    yield child;
    yield* runningNodes(child, arguments_, nils);
  }
}

function* takenBranches(statement: SyntaxNode, arguments_: Set<string>, nils: Set<string>): Generator<SyntaxNode> {
  const clauses = [statement, ...statement.namedChildren.filter((child) => child.type === "elseif_statement" || child.type === "else_statement")];

  for (const clause of clauses) {
    const condition = clause.type === "else_statement" ? undefined : clause.namedChildren[0];
    const truth = condition ? truthWhenNil(condition, nils) : true;

    if (condition) {
      yield condition;
      yield* runningNodes(condition, arguments_, nils);
    }

    if (truth === false) continue;

    if (truth === undefined && mentions(condition, arguments_)) {
      // A branch that may or may not run leaves whatever it assigns unknown
      for (const node of ownNodes(statement)) {
        if (node.type === "assignment_statement") assignmentParts(node).targets.forEach((target) => nils.delete(target.text));
      }
      return;
    }

    const block = clause.namedChildren.find((child) => child.type === "block");
    if (block) {
      yield block;
      yield* runningNodes(block, arguments_, nils);
    }

    if (truth === true) return;
  }
}

function parametersOf(fn: SyntaxNode): string[] {
  const parameters = fn.namedChildren.find((child) => child.type === "parameters");
  const variadic = parameters?.namedChildren.some((parameter) => parameter.namedChildren.some((child) => child.type === "vararg_expression"));
  const names = [...parameterBindingNames(parameters), ...(variadic ? ["..."] : [])];
  const declaredAsMethod = fn.type === "function_declaration" && fn.namedChildren[0]?.type === "method_index_expression";
  return declaredAsMethod ? ["self", ...names] : names;
}

function isRequireCall(node: SyntaxNode | undefined): boolean {
  return node?.type === "function_call" && calleeOf(node)?.text === "require";
}

function assignmentParts(statement: SyntaxNode): { targets: SyntaxNode[]; values: SyntaxNode[] } {
  const assignment = statement.type === "assignment_statement"
    ? statement
    : statement.namedChildren.find((child) => child.type === "assignment_statement");
  const targets = variableListTargets(assignment?.namedChildren.find((child) => child.type === "variable_list"));
  const values = assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];

  return { targets: targets.map(unwrapExpression), values: values.map(unwrapExpression) };
}

function singleAssignment(statement: SyntaxNode): { target: SyntaxNode; value: SyntaxNode } | null {
  const { targets, values } = assignmentParts(statement);
  return targets.length === 1 && values.length === 1 ? { target: targets[0]!, value: values[0]! } : null;
}

function member(node: SyntaxNode | undefined, owners: Set<string>): string | null {
  if (node?.type !== "dot_index_expression" && node?.type !== "method_index_expression") return null;
  const [object, name] = node.namedChildren;
  const owner = object && unwrapExpression(object);

  return owner?.type === "identifier" && owners.has(owner.text) && name ? name.text : null;
}

// Cleanup libraries call each object's own release method by a computed name, as in `object[method](object)`
function isDynamicIndex(node: SyntaxNode): boolean {
  if (node.type !== "bracket_index_expression") return false;
  const [object, key] = node.namedChildren;

  return object?.text !== "self" && key?.type !== "string" && key?.type !== "number";
}

function sameValue(left: SyntaxNode | undefined, right: SyntaxNode | undefined): boolean {
  return Boolean(left && right) && left!.text.replace(/\s+/g, "") === right!.text.replace(/\s+/g, "");
}

function isReleasingMember(node: SyntaxNode): boolean {
  if (node.type !== "dot_index_expression" && node.type !== "method_index_expression") return false;
  const [object, name] = node.namedChildren;

  return object?.text !== "self" && Boolean(name && RELEASING_METHODS.has(name.text));
}

function returnedExpression(root: SyntaxNode): SyntaxNode | undefined {
  const statements = root.namedChildren.filter((child) => child.type === "return_statement");
  const value = statements.at(-1)?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];

  return value && unwrapExpression(value);
}

// The function a module returns, directly or through the top-level local that holds it
function exportedFunction(root: SyntaxNode, returned: SyntaxNode | undefined): SyntaxNode | null {
  if (returned?.type === "function_definition") return returned;
  if (returned?.type !== "identifier") return null;

  let found: SyntaxNode | null = null;
  for (const statement of root.namedChildren) {
    if (statement.type === "function_declaration" && statement.namedChildren[0]?.type === "identifier" && statement.namedChildren[0].text === returned.text) {
      found = statement;
    } else if (statement.type === "variable_declaration") {
      const assignment = singleAssignment(statement);
      if (assignment?.target.text === returned.text) found = assignment.value.type === "function_definition" ? assignment.value : null;
    }
  }
  return found;
}

function declaresLocal(fn: SyntaxNode, name: string): boolean {
  for (const node of ownNodes(bodyOf(fn) ?? fn)) {
    if (node.type === "variable_declaration" && assignmentParts(node).targets.some((target) => target.text === name)) return true;
    if (node.type === "for_statement" && loopBindingNames(node).has(name)) return true;
  }
  return false;
}

// Reading a callback to test whether it was passed does not use what it returns
function onlyTested(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (["if_statement", "elseif_statement", "while_statement"].includes(parent.type)) return sameNode(parent.namedChildren[0], node);
  if (parent.type === "unary_expression") return true;
  if (parent.type !== "binary_expression") return false;
  const operator = parent.children.find((child) => child.type === "==" || child.type === "~=");
  return Boolean(operator) && parent.namedChildren.some((side) => side.type === "nil");
}

/** Parameters of the exported function that it only ever calls as statements, so whatever they return is dropped */
function ignoredCallbackReturns(fn: SyntaxNode): number[] {
  const parameters = parametersOf(fn).filter((name) => name !== "self" && name !== "...");
  const body = bodyOf(fn);
  if (!body) return [];

  const nested = descendants(body).filter(isFunction);
  return parameters.flatMap((name, index) => {
    // A name bound again anywhere inside could be a different value, so the parameter is left unproven
    if (declaresLocal(fn, name) || nested.some((inner) => parametersOf(inner).includes(name) || declaresLocal(inner, name))) return [];

    let called = false;
    for (const node of descendants(body)) {
      if (node.type !== "identifier" || node.text !== name || isPropertyName(node)) continue;
      const call = node.parent;
      if (call?.type === "function_call" && sameNode(call.namedChildren[0], node) && (call.parent?.type === "block" || call.parent?.type === "chunk")) {
        called = true;
        continue;
      }
      if (!onlyTested(node)) return [];
    }
    return called ? [index] : [];
  });
}

function descendants(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  const visit = (current: SyntaxNode) => {
    for (const child of current.namedChildren) {
      result.push(child);
      visit(child);
    }
  };
  visit(node);
  return result;
}

// Whether calling the function undoes something, such as disconnecting, cancelling, or removing a listener from a table
function releasesSomething(fn: SyntaxNode): boolean {
  return descendants(bodyOf(fn) ?? fn).some((node) => {
    if (node.type === "assignment_statement") {
      const { targets, values } = assignmentParts(node);
      return targets.length === 1 && values[0]?.type === "nil" && (targets[0]!.type === "bracket_index_expression" || targets[0]!.type === "dot_index_expression");
    }
    if (node.type !== "function_call") return false;
    const callee = calleeOf(node);
    if (!callee) return false;
    if (RELEASING_FUNCTIONS.has(callee.text) || callee.text === "table.remove" || callee.text === "table.clear") return true;
    return callee.type === "method_index_expression" && RELEASING_METHODS.has(callee.namedChildren[1]?.text ?? "");
  });
}

// Functions like `subscribe(listener)` that hand back a function undoing what they did
function returnsReleaser(fn: SyntaxNode): boolean {
  const body = bodyOf(fn);
  if (!body) return false;

  const localFunctions = new Map<string, SyntaxNode>();
  for (const node of body.namedChildren) {
    if (node.type === "function_declaration" && node.namedChildren[0]?.type === "identifier") localFunctions.set(node.namedChildren[0].text, node);
    const assignment = node.type === "variable_declaration" ? singleAssignment(node) : null;
    if (assignment?.value.type === "function_definition") localFunctions.set(assignment.target.text, assignment.value);
  }

  const returned = [...ownNodes(body)]
    .filter((node) => node.type === "return_statement")
    .map((node) => node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0])
    .filter((value): value is SyntaxNode => value !== undefined)
    .map(unwrapExpression);
  if (returned.length === 0) return false;

  // A releaser the function also calls itself, say once an animation ends, cleans up even when callers drop it
  const calledInside = (name: string) => descendants(body).some((node) => node.type === "function_call" && calleeOf(node)?.type === "identifier" && calleeOf(node)?.text === name);

  return returned.every((value) => {
    const released = value.type === "function_definition" ? value : value.type === "identifier" ? localFunctions.get(value.text) : undefined;
    return released !== undefined && releasesSomething(released) && !(value.type === "identifier" && calledInside(value.text));
  });
}

// The functions a module exports by name, with "" for a function it returns directly
function exportedFunctions(root: SyntaxNode, returned: SyntaxNode | undefined): Map<string, SyntaxNode> {
  const exported = new Map<string, SyntaxNode>();
  const direct = exportedFunction(root, returned);
  if (direct) exported.set("", direct);

  const localFunctions = new Map<string, SyntaxNode>();
  const table = returned?.type === "identifier" ? new Set([returned.text]) : new Set<string>();

  for (const statement of root.namedChildren) {
    if (statement.type === "function_declaration") {
      const name = statement.namedChildren[0];
      const method = member(name, table);
      if (method) exported.set(method, statement);
      else if (name?.type === "identifier") localFunctions.set(name.text, statement);
      continue;
    }
    const assignment = singleAssignment(statement);
    if (!assignment || assignment.value.type !== "function_definition") continue;
    const method = member(assignment.target, table);
    if (method) exported.set(method, assignment.value);
    else if (assignment.target.type === "identifier") localFunctions.set(assignment.target.text, assignment.value);
  }

  if (returned?.type === "table_constructor") {
    for (const field of returned.namedChildren) {
      const [key, value] = field.namedChildren;
      const fn = value?.type === "function_definition" ? value : value?.type === "identifier" ? localFunctions.get(value.text) : undefined;
      if (key?.type === "identifier" && fn) exported.set(key.text, fn);
    }
  }

  return exported;
}

/** Reads the class a module returns: how to build it, and which of its methods release what it holds. Given `exported`, reads that top-level local as if the module returned it */
export function moduleCleanupClass(root: SyntaxNode, exported?: SyntaxNode): ModuleCleanupClass {
  const returned = exported ?? returnedExpression(root);
  if (returned && isRequireCall(returned)) return { summary: null, forward: argumentsOf(returned)[0]?.text ?? null };

  const module = moduleClass(root, returned);
  if (module.forward) return module;

  const fn = exportedFunction(root, returned);
  const ignored = fn ? ignoredCallbackReturns(fn) : [];
  const subscriptions = [...exportedFunctions(root, returned)].filter(([, candidate]) => returnsReleaser(candidate)).map(([name]) => name).sort();
  if (ignored.length === 0 && subscriptions.length === 0) return module;

  return {
    summary: {
      constructors: [],
      releasing: [],
      ...module.summary,
      ...(ignored.length > 0 ? { ignoredCallbackReturns: ignored } : {}),
      ...(subscriptions.length > 0 ? { subscriptions } : {}),
    },
    forward: null,
  };
}

function moduleClass(root: SyntaxNode, returned: SyntaxNode | undefined): ModuleCleanupClass {
  const none = { summary: null, forward: null };

  // Constructors are recognized by their setmetatable call, so most modules are ruled out by their text alone
  const constructs = root.text.includes("setmetatable");
  if (!constructs && (returned?.type !== "identifier" || !root.text.includes("require"))) return none;

  const topLevelValues = new Map<string, SyntaxNode>();

  for (const statement of root.namedChildren) {
    if (statement.type !== "variable_declaration") continue;
    const assignment = singleAssignment(statement);
    if (assignment?.target.type === "identifier") topLevelValues.set(assignment.target.text, assignment.value);
  }

  if (returned?.type === "identifier" && isRequireCall(topLevelValues.get(returned.text))) {
    return { summary: null, forward: argumentsOf(topLevelValues.get(returned.text)!)[0]?.text ?? null };
  }

  if (!constructs) return none;

  // Exported names map to the class table's members, directly or through a table of constructors
  let classTable: string | null = null;
  const exported = new Map<string, string>();

  if (returned?.type === "identifier") {
    classTable = returned.text;
  } else if (returned?.type === "table_constructor") {
    for (const field of returned.namedChildren) {
      const [key, value] = field.namedChildren;
      const reference = value && unwrapExpression(value);
      const [object, name]: Array<SyntaxNode | undefined> = reference?.type === "dot_index_expression" ? reference.namedChildren : [];
      if (!key || object?.type !== "identifier" || !name) continue;
      if (classTable && classTable !== object.text) return { summary: null, forward: null };
      classTable = object.text;
      exported.set(key.text, name.text);
    }
  }

  if (!classTable) return none;

  const classNames = new Set([classTable]);
  for (const [name, value] of topLevelValues) {
    if (value.type === "identifier" && classNames.has(value.text)) classNames.add(name);
  }

  const methods = new Map<string, SyntaxNode>();
  const aliases = new Map<string, string>();
  const localFunctions = new Map<string, SyntaxNode>();

  for (const statement of root.namedChildren) {
    if (statement.type === "function_declaration") {
      const name = statement.namedChildren[0];
      const method = member(name, classNames);
      if (method) methods.set(method, statement);
      else if (name?.type === "identifier") localFunctions.set(name.text, statement);
      continue;
    }

    const assignment = singleAssignment(statement);
    if (!assignment) continue;

    const method = member(assignment.target, classNames);
    const value = assignment.value;

    if (method && value.type === "function_definition") methods.set(method, value);
    else if (method && member(value, classNames)) aliases.set(method, member(value, classNames)!);
    else if (method && value.type === "identifier" && localFunctions.has(value.text)) methods.set(method, localFunctions.get(value.text)!);
    else if (assignment.target.type === "identifier" && value.type === "function_definition") localFunctions.set(assignment.target.text, value);
  }

  const methodNamed = (name: string): SyntaxNode | undefined => {
    const seen = new Set<string>();
    let current = name;
    while (aliases.has(current) && !seen.has(current)) {
      seen.add(current);
      current = aliases.get(current)!;
    }
    return methods.get(current);
  };

  const releasing = new Map<string, boolean>();

  // Whether calling fn releases something, given which parameters hold the caller's own arguments and which are nil
  const releases = (fn: SyntaxNode, arguments_: Set<string>, absent: Set<string>): boolean => {
    const key = `${fn.id}:${[...arguments_].sort().join(",")}:${[...absent].sort().join(",")}`;
    const known = releasing.get(key);
    if (known !== undefined) return known;

    // A recursive call proves nothing by itself, so it counts as not releasing
    releasing.set(key, false);
    const body = bodyOf(fn);
    // Values built from the caller's arguments only release what the caller names, so they prove nothing
    const fromArguments = new Set(arguments_);
    const nils = new Set(absent);
    // Locals holding a release method, with the object it belongs to
    const releasingLocals = new Map<string, SyntaxNode | undefined>();
    let result = false;

    const releasesThrough = (callee: SyntaxNode | undefined, passed: SyntaxNode[]): boolean => {
      if (!callee) return false;
      const parameters = parametersOf(callee);
      const last = passed.at(-1) && unwrapExpression(passed.at(-1)!);
      // A trailing call or vararg can fill any number of parameters
      const expands = last?.type === "function_call" || last?.type === "vararg_expression";
      const forwarded = new Set(parameters.filter((_, index) => passed[index] && mentions(passed[index], fromArguments)));
      const missing = new Set(parameters.filter((name, index) => name !== "..." && (passed[index] ? isNil(passed[index], nils) : !expands)));
      return releases(callee, forwarded, missing);
    };

    for (const node of body ? runningNodes(body, fromArguments, nils) : []) {
      if (node.type === "variable_declaration" || node.type === "assignment_statement") {
        const { targets, values } = assignmentParts(node);
        const names = targets.filter((target) => target.type === "identifier").map((target) => target.text);
        const value = values.length === 1 ? values[0] : undefined;
        names.forEach((name) => nils.delete(name));

        if (values.some((candidate) => mentions(candidate, fromArguments))) names.forEach((name) => fromArguments.add(name));
        else if (names.length === 1 && value && (isDynamicIndex(value) || isReleasingMember(value))) releasingLocals.set(names[0]!, value.namedChildren[0]);
        continue;
      }

      if (node.type !== "function_call") continue;

      const wrapped = CALLING_WRAPPERS.has(calleeOf(node)?.text ?? "") ? argumentsOf(node)[0] : undefined;
      const callee = wrapped ? unwrapExpression(wrapped) : calleeOf(node);
      if (!callee) continue;

      const passed = wrapped ? argumentsOf(node).slice(1) : argumentsOf(node);
      const receiver = callee.type === "method_index_expression" ? callee.namedChildren[0] : undefined;
      const passedWithSelf = receiver ? [receiver, ...passed] : passed;
      const target = callee.type === "identifier" || RELEASING_FUNCTIONS.has(callee.text) ? passed[0] : callee.namedChildren[0];
      const ownTarget = !mentions(target, fromArguments);

      if (receiver?.text === "self") {
        const method = callee.namedChildren[1] && methodNamed(callee.namedChildren[1].text);
        result = releasesThrough(method, passedWithSelf);
      } else if (member(callee, classNames)) {
        result = releasesThrough(methodNamed(member(callee, classNames)!), passedWithSelf);
      } else if (RELEASING_FUNCTIONS.has(callee.text) || isReleasingMember(callee)) {
        result = ownTarget;
      } else if (isDynamicIndex(callee)) {
        result = ownTarget && sameValue(passed[0], callee.namedChildren[0]);
      } else if (callee.type === "identifier") {
        const method = releasingLocals.has(callee.text);
        result = (method && ownTarget && sameValue(passed[0], releasingLocals.get(callee.text)))
          || releasesThrough(localFunctions.get(callee.text), passed);
      }

      if (result) break;
    }

    releasing.set(key, result);
    return result;
  };

  const constructsInstance = (fn: SyntaxNode): boolean => {
    const body = bodyOf(fn);

    for (const node of body ? ownNodes(body) : []) {
      if (node.type !== "function_call" || calleeOf(node)?.text !== "setmetatable") continue;
      const metatable = argumentsOf(node)[1] && unwrapExpression(argumentsOf(node)[1]!);
      if (metatable?.type === "identifier" && classNames.has(metatable.text)) return true;
      if (metatable?.type !== "table_constructor") continue;

      for (const field of metatable.namedChildren) {
        const [key, value] = field.namedChildren;
        if (key?.text === "__index" && value && classNames.has(unwrapExpression(value).text)) return true;
      }
    }

    return false;
  };

  const constructorMembers = [...methods].filter(([, fn]) => constructsInstance(fn)).map(([name]) => name);
  const constructors = exported.size > 0
    ? [...exported].filter(([, name]) => constructorMembers.includes(name)).map(([key]) => key)
    : constructorMembers;
  if (constructors.length === 0) return { summary: null, forward: null };

  const names = [...new Set([...methods.keys(), ...aliases.keys()])];
  // Cleanup calls release everything without saying what, so methods are judged as called with no arguments
  const releasesWithoutArguments = (fn: SyntaxNode) => {
    const parameters = new Set(parametersOf(fn).filter((name) => name !== "self"));
    return releases(fn, parameters, parameters);
  };

  return {
    summary: {
      constructors: constructors.sort(),
      releasing: names.filter((name) => {
        const fn = methodNamed(name);
        return fn !== undefined && releasesWithoutArguments(fn);
      }).sort(),
    },
    forward: null,
  };
}
