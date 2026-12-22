import { rulesById } from "./rules";
import type { CallStep, Diagnostic, RuleGuidance } from "./types";

export interface ResolvedPresentation extends RuleGuidance {
  summary: string;
}

export function callPathText(callPath: CallStep[] | undefined): string | undefined {
  return callPath && `How it gets there: ${callPath.map((step) => `${step.at} ${step.verb} ${step.code}`).join(", ")}`;
}

export function presentationFor(diagnostic: Diagnostic): ResolvedPresentation {
  const guidance = rulesById.get(diagnostic.rule)?.guidance;

  return {
    summary: diagnostic.summary ?? guidance?.summary ?? diagnostic.message,

    explanation: diagnostic.explanation ?? guidance?.explanation,
    help: diagnostic.help ?? guidance?.help,
    example: diagnostic.fixPreview ?? guidance?.example,
    caveat: diagnostic.caveat ?? guidance?.caveat,
  };
}
