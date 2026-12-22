import type { SyntaxNode, SyntaxTree } from "./syntax";

export type Severity = "error" | "warning" | "suggestion";

export type Category =
  | "Hooks"
  | "Render"
  | "Effects"
  | "State"
  | "Components"
  | "Bindings"
  | "Roblox"
  | "Luau"
  | "Performance";

export type ScanScope = "full" | "files" | "changed" | "lines";
export type BlockingLevel = "error" | "warning" | "none";

export interface Location {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface FixPreview {
  before: string;
  after: string;
  note?: string;
  // exact: safe to apply as shown. review: a concrete change to this code that
  // may not keep every behavior. pattern: shows the shape of the fix
  kind?: "exact" | "review" | "pattern";
}

export interface RuleGuidance {
  summary?: string;
  explanation?: string;
  help?: string;
  example?: FixPreview;
  caveat?: string;
}

export interface CallStep {
  at: string;
  verb: "calls" | "runs";
  code: string;
}

export interface Diagnostic {
  id: string;
  rule: string;
  category: Category;
  severity: Severity;
  message: string;
  summary?: string;
  explanation?: string;
  help?: string;
  caveat?: string;
  file: string;
  location: Location;
  highlights?: Location[];
  fixPreview?: FixPreview;
  /** The calls that lead from the reported line to the code that causes the problem */
  callPath?: CallStep[];
  editorRanges?: Array<{ location: Location; summary?: string }>;
  rootCause?: string;
}

export interface RuleDefinition {
  id: string;
  category: Category;
  severity: RuleSetting;
  lspEnabled?: boolean;
  description: string;
  guidance?: RuleGuidance;
  run(context: RuleContext): DiagnosticInput[];
}

export interface DiagnosticInput {
  node: SyntaxNode;
  highlights?: SyntaxNode[];
  message: string;
  /** Findings with the same value come from one defect, so they count once in the score */
  rootCause?: string;
  summary?: string;
  explanation?: string;
  help?: string;
  caveat?: string;
  severity?: Severity;
  fixPreview?: FixPreview;
  callPath?: CallStep[];
  editorRanges?: Array<{ node: SyntaxNode; summary?: string }>;
}

export interface FunctionInfo {
  node: SyntaxNode;
  body: SyntaxNode | null;
  name: string | null;
  parameters: string[];
  isComponent: boolean;
  isHook: boolean;
}

export interface StateBinding {
  valueName: string;
  setterName: string;
  declaration: SyntaxNode;
  call: SyntaxNode;
  initializer: SyntaxNode | null;
  owner: FunctionInfo | null;
}

export interface ReactModel {
  allNodes: SyntaxNode[];
  isReactFile: boolean;
  reactNamespaces: Set<string>;
  reactRobloxNamespaces: Set<string>;
  aliases: Map<string, string>;
  stateSetters: Map<string, string>;
  stateValues: Map<string, string>;
  stateBindings: StateBinding[];
  refVariables: Set<string>;
  bindingSetters: Set<string>;
  stableVariables: Set<string>;
  refVariablesByFunction: Map<number, Set<string>>;
  stableVariablesByFunction: Map<number, Set<string>>;
  /** Hook calls whose result keeps its identity, wherever the result goes */
  stableHookCalls: Set<number>;
  externalMutableVariablesByFunction: Map<number, Set<string>>;
  instanceVariablesByFunction: Map<number, Set<string>>;
  componentLocals: Map<number, Set<string>>;
  functions: FunctionInfo[];
  functionByNode: Map<number, FunctionInfo>;
}

export type BindingCandidateSourceKind =
  "instance-property" | "external-state" | "derived-external-state";

export type BindingCandidateMirrorConfidence = "strong" | "possible" | "none";

export interface BindingCandidateHookSummary {
  name: string;
  highFrequency: boolean;
  external: boolean;
  sourceKind: BindingCandidateSourceKind;
  mirrorConfidence: BindingCandidateMirrorConfidence;
  observedPropertyName?: string;
  observedPropertyParameterIndex?: number;
  bindingModeParameterIndex?: number;
  bindingModeParameterName?: string;
  bindingWhenTruthy?: boolean;
}

export interface ConditionalHookModeSummary {
  name?: string;
  parameterIndexes: number[];
  parameterNames: string[];
  conditionVariables: Record<string, number>;
  /** Relative property path for a condition expression, e.g. `options.binding` -> `binding`. */
  conditionAccessPaths: Record<string, string>;
  knownCallSites: number;
  dynamicCallSites: number;
}

export interface ExternalCallbackFunctionSummary {
  name: string;
  callbackParameterIndexes: number[];
  highFrequency: boolean;
}

/** One function on the path from a called function to the code that changes outside state */
export interface SourceEffectStep {
  name: string;
  file: string;
  line?: number;
  code?: string;
}

export type HookValueIdentity = "stable" | "fresh";

/** Stable values are the same or behave the same on every render. Fresh ones can go stale */
export type HookValue = HookValueIdentity | { module: string; position: number; member?: string } | null;

export interface HookReturnSummary {
  /** One entry per returned value */
  positions: HookValue[];
  /** Named fields of a returned table */
  fields: Record<string, HookValue>;
  /** Hooks a module returns as fields of its table, or the id of the module each one is required from */
  members?: Record<string, HookReturnSummary | string>;
  /** Set when the hook hands some of its arguments to React as a dependency table */
  forwardsDeps?: HookDependencyForwarding;
  /** Arguments the hook hands to React as an effect callback, so their return value is its cleanup */
  effectCallbacks?: number[];
}

export interface HookDependencyForwarding {
  /** Arguments that end up in a React dependency table */
  deps: number[];
  /** Arguments the hook only reads again when those dependencies change */
  callbacks: number[];
  /** Dependency arguments the hook replaces with an empty table when they are left out */
  emptyWhenMissing: number[];
}

/** A binding, one updated every frame, or another module's hook result to settle later */
export type BindingValue = "binding" | "frame" | { module: string; position: number; member?: string } | null;

export interface BindingReturnSummary {
  /** One entry per value the exported hook returns */
  positions: BindingValue[];
  /** Hooks re-exported as fields of the module's table, keyed by field */
  members?: Record<string, BindingValue[]>;
  /** Module ids of re-exported fields, until members are settled */
  memberModules?: Record<string, string>;
}

/** A class whose instances hold resources, read from the module that defines it */
export interface CleanupClassSummary {
  /** Functions on the class table that return a new instance */
  constructors: string[];
  /** Instance methods that disconnect, destroy or cancel what the instance holds */
  releasing: string[];
  /** Parameters of the function the module exports that it calls without using what they return */
  ignoredCallbackReturns?: number[];
  /** Exported functions that return a function undoing what they did, with "" for the export itself */
  subscriptions?: string[];
}

export interface SourceEffectModuleSummary {
  effectfulMembers: Set<string>;
  /** Path to the outside change for each effectful member, keyed by member name or "" for the export */
  effectTraces?: Map<string, SourceEffectStep[]>;
  /** Where each receiver-mutating member changes its receiver */
  receiverTraces?: Map<string, SourceEffectStep[]>;
  effectfulExport: boolean;
  /** Members that mutate their receiver but are not otherwise proven globally effectful. */
  mutatingMembers: Set<string>;
  /** Parameters mutated by the module's exported function. */
  mutatingExportParameters: Set<number>;
  /** Parameters mutated by exported/member functions, keyed by member name. */
  mutatingMemberParameters: Map<string, Set<number>>;
  /** Parameters mutated by named module-local functions in this source file. */
  localMutatingParameters: Map<string, Set<number>>;
  instanceFactories: Set<string>;
  /** Set when the module exports a hook */
  hookReturn?: HookReturnSummary;
  /** Set when the module exports a hook returning a binding, or a table of re-exported hooks */
  bindingReturn?: BindingReturnSummary;
  /** Set when the module exports a class with constructors */
  cleanupClass?: CleanupClassSummary;
  /** Id of the scanned module this one re-exports its class from */
  cleanupForward?: string;
}

export interface ComponentExportSummary {
  forwardsRef: boolean;
}

export interface ProjectModel {
  memoizedModules: Map<string, "shallow" | "custom">;
  bindingCandidateHooks: Map<string, BindingCandidateHookSummary>;
  externalCallbackModules: Map<string, ExternalCallbackFunctionSummary>;
  bindingApiAlternatives: Map<string, string>;
  bindingCompatibleComponentProps: Map<string, Set<string>>;
  staticIterationTables: Map<string, Set<string>>;
  /** Returned module table fields that are fixed once the module finishes loading */
  loadTimeModuleFields: Map<string, Set<string>>;
  conditionalHookModes: Map<string, ConditionalHookModeSummary>;
  /** Project modules exporting use* functions, classified by whether they currently execute React hook topology. */
  reactHookModules: Map<string, boolean>;
  /** Modules that export a function component, and whether it forwards refs */
  componentExports: Map<string, ComponentExportSummary>;
  /** Hooks that return a fresh copy of a subscribed store on every change, keyed to the hook name */
  sourceEffects: Map<string, SourceEffectModuleSummary>;
}

export interface SourceFile {
  absolutePath: string;
  relativePath: string;
  source: string;
  tree: SyntaxTree;
  root: SyntaxNode;
  model: ReactModel;
  project: ProjectModel;
}

export interface RuleContext extends SourceFile {
  findCalls(): SyntaxNode[];
  getCallPath(node: SyntaxNode): string | null;
  resolveCallPath(path: string): string;
  callArguments(node: SyntaxNode): SyntaxNode[];
  nearestFunction(node: SyntaxNode): FunctionInfo | null;
  containingComponent(node: SyntaxNode): FunctionInfo | null;
  isDirectlyExecutedInFunction(node: SyntaxNode, fn: FunctionInfo): boolean;
  walk(node?: SyntaxNode): Iterable<SyntaxNode>;
}

export type RuleSetting = "off" | Severity;

export interface DoctorConfig {
  include?: string[];
  ignore?: string[];
  rules?: Record<string, RuleSetting>;
  scope?: ScanScope;
  diff?: boolean | string;
  base?: string;
  verbose?: boolean;
  blocking?: BlockingLevel;
  warnings?: boolean;
  respectInlineDisables?: boolean;
  projects?: string[];
  categories?: Category[];
}

export interface ScanFileInput {
  absolutePath: string;
  relativePath?: string;
  source?: string;
  forceScan?: boolean;
}

export interface ScanProgress {
  current: number;
  total: number;
  file?: string;
  phase?: string;
  label?: string;
  partial?: boolean;
}

export interface ScanOptions {
  cwd?: string;
  projectRoot?: string;
  minSeverity?: Severity;
  config?: DoctorConfig;
  files?: ScanFileInput[];
  categories?: Category[];
  respectInlineDisables?: boolean;
  maxDurationMs?: number;
  deadlineAt?: number;
  onProgress?: (progress: ScanProgress) => void;
  progressPhase?: string;
  cache?: boolean;
  parallel?: boolean;
}

export interface ScanReport {
  schemaVersion: 1;
  root: string;
  scannedFiles: number;
  candidateFiles?: number;
  durationMs: number;
  score: number;
  counts: Record<Severity, number>;
  diagnostics: Diagnostic[];
  partial?: boolean;
  skippedFiles?: string[];
  unverifiedFiles?: string[];
  scope?: ScanScope | "staged";
  base?: string;
  changedFiles?: string[];
  projects?: string[];
  notes?: string[];
}
