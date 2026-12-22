import type { RuleDefinition } from "../types";

export const parseErrors: RuleDefinition = {
  id: "react-luau/parse-error",
  category: "Luau",
  severity: "error",
  lspEnabled: false,
  description: "Report Luau syntax errors that keep the file from forming a complete syntax tree",

  guidance: {
    explanation: "Doctor can only read part of this file, so other findings in it can be missing or wrong",
    help: "Fix the syntax error first, then scan again. The mistake is often a line or two above this one",
  },

  run(context) {
    return context.tree.errors.map((error) => ({
      node: error.node,
      message: error.message,
    }));
  },
};
