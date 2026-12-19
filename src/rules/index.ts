import type { RuleDefinition } from "../types";
import {
  noBindingAsValue,
  noBindingGetValueInRender,
  noCreateBindingInRender,
  noGetValueInBindingMap,
} from "./binding-rules";
import { noCallComponentAsFunction } from "./no-call-component-as-function";
import { noMutatingStateUpdater } from "./no-mutating-state-updater";
import { noElementMutation } from "./no-element-mutation";
import { memoComparatorMissingProp } from "./memo-comparator-missing-prop";
import { noDerivedStateInUpdater } from "./no-derived-state-in-updater";
import { useMemoMustReturn } from "./usememo-must-return";
import { fixExampleForRule } from "./examples";
import { effectNeedsCleanup } from "./effect-needs-cleanup";
import { noDiscardedCleanup } from "./no-discarded-cleanup";
import { noUnparentedInstance } from "./no-unparented-instance";
import { noUnguardedAsyncSetState, noYieldInEffect } from "./effect-async-rules";

import {
  noDerivedStateEffect,
  noEffectWithFreshDeps,
  noMutableInDeps,
  noSelfUpdatingEffect,
} from "./effect-state-rules";

import { exhaustiveDeps } from "./exhaustive-deps";
import { noParentSyncEffect, noStateRelayEffect } from "./forwarding-effects";
import { noArrayIndexAsKey } from "./no-array-index-as-key";
import { noCreateContextInRender } from "./no-create-context-in-render";
import { noLayoutMeasurementRestartingEffect } from "./no-layout-measurement-restarting-effect";
import { noMemoWithoutDeps } from "./no-memo-without-deps";
import { noNestedComponentDefinition } from "./no-nested-component-definition";
import { noPropMutation } from "./no-prop-mutation";
import { noStaticNameProp } from "./no-static-name-prop";
import { noFunctionHostProp } from "./no-function-host-prop";
import { noInstanceAsEventValue } from "./no-instance-as-event-value";
import { noRefOnFunctionComponent } from "./no-ref-on-function-component";
import { noBindingInDeps } from "./no-binding-in-deps";
import { noRefObjectInDeps } from "./no-ref-object-in-deps";
import { noSnapshotOverwritingEdits } from "./no-snapshot-overwriting-edits";
import { noRandomKey } from "./no-random-key";
import { noImpureReadInRender } from "./no-impure-read-in-render";
import { noSetStateInRender } from "./no-set-state-in-render";
import { noSetterAsEventHandler } from "./no-setter-as-event-handler";
import { noTruncatedMultivalue } from "./no-truncated-multivalue";
import { noFalseHostProp } from "./no-false-host-prop";
import { casHandlerCancel, casHandlerReturn } from "./context-action-rules";
import { noImperativeWriteToManagedProp } from "./no-imperative-write-to-managed-prop";
import { orDefaultAfterArithmetic } from "./or-default-after-arithmetic";
import { parseErrors } from "./parse-errors";

import {
  noExpensiveBindingMap,
  preferUseRefForMutableCell,
  rerenderHighFrequencyState,
  rerenderRepeatedCollectionScan,
  rerenderStaticDiscoveryInRender,
  rerenderStaticState,
  rerenderUnnecessaryUseCallback,
  rerenderUnnecessaryUseMemo,
  rerenderUnstableMemoProps,
} from "./performance-rules";

import {
  preferBindingOverState,
  preferBindingOverStateCandidate,
} from "./prefer-binding-over-state";

import { noCreateRootInRender } from "./react-roblox-lifecycle";
import { noRefCurrentInRender } from "./ref-rules";

import {
  noSideEffectsInRender,
  noTaskSpawnInRender,
  noYieldInRender,
} from "./render-side-effects";

import { preferStoreSelector } from "./prefer-store-selector";
import { rulesOfHooks } from "./rules-of-hooks";

import {
  noDirectStateMutation,
  rerenderFunctionalSetstate,
  rerenderLazyRefInit,
  rerenderLazyStateInit,
  rerenderStateOnlyInHandlers,
} from "./state-performance";

import { unstableContextValue } from "./unstable-context-value";

const definitions: RuleDefinition[] = [
  parseErrors,
  rulesOfHooks,
  exhaustiveDeps,
  noMemoWithoutDeps,
  noBindingInDeps,
  effectNeedsCleanup,
  noDiscardedCleanup,
  noUnparentedInstance,
  noYieldInEffect,
  noUnguardedAsyncSetState,
  noDerivedStateEffect,
  noSelfUpdatingEffect,
  noSnapshotOverwritingEdits,
  noParentSyncEffect,
  noStateRelayEffect,
  noLayoutMeasurementRestartingEffect,
  noEffectWithFreshDeps,
  noMutableInDeps,
  noRefObjectInDeps,
  preferBindingOverState,
  preferBindingOverStateCandidate,
  rerenderUnstableMemoProps,
  rerenderHighFrequencyState,
  noExpensiveBindingMap,
  rerenderUnnecessaryUseMemo,
  rerenderUnnecessaryUseCallback,
  rerenderStaticDiscoveryInRender,
  rerenderRepeatedCollectionScan,
  rerenderStaticState,
  preferUseRefForMutableCell,
  rerenderFunctionalSetstate,
  rerenderLazyStateInit,
  rerenderLazyRefInit,
  rerenderStateOnlyInHandlers,
  preferStoreSelector,
  noSetStateInRender,
  noMutatingStateUpdater,
  noDerivedStateInUpdater,
  noSetterAsEventHandler,
  noInstanceAsEventValue,
  noRefOnFunctionComponent,
  noCallComponentAsFunction,
  noCreateBindingInRender,
  noBindingGetValueInRender,
  noGetValueInBindingMap,
  noBindingAsValue,
  memoComparatorMissingProp,
  useMemoMustReturn,
  noDirectStateMutation,
  noRefCurrentInRender,
  noCreateContextInRender,
  noNestedComponentDefinition,
  noRandomKey,
  noYieldInRender,
  noTaskSpawnInRender,
  noSideEffectsInRender,
  noImpureReadInRender,
  noCreateRootInRender,
  noFunctionHostProp,
  noPropMutation,
  noElementMutation,
  noStaticNameProp,
  noArrayIndexAsKey,
  unstableContextValue,
  noTruncatedMultivalue,
  orDefaultAfterArithmetic,
  noFalseHostProp,
  casHandlerReturn,
  casHandlerCancel,
  noImperativeWriteToManagedProp,
];

export const rules: RuleDefinition[] = definitions.map((rule) => ({
  ...rule,

  guidance: {
    ...rule.guidance,
    example: rule.guidance?.example ?? fixExampleForRule(rule.id),
  },
}));

export const rulesById = new Map(rules.map((rule) => [rule.id, rule]));
