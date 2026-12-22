import type { RuleDefinition } from "../types";

export const parseErrors: RuleDefinition = {
  id: "react-luau/parse-error",
  category: "Luau",
  severity: "error",
  lspEnabled: false,
  description: "Report Luau syntax errors that keep the file from forming a complete syntax tree",

  guidance: {
    explanation: "This is not valid Luau, so Doctor cannot tell how the code around it fits together. Other findings in this file can be missing or wrong until this is fixed",
    help: "Fix the syntax error and scan again. The mistake is often a line or two above",
  },

  run(context) {
    return context.tree.errors.map((error) => ({
      node: error.node,
      message: error.message,
    }));
  },
};
