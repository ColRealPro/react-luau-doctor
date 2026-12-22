import { expect, test } from "bun:test";
import type { Diagnostic } from "../src/types";
import { renderWhyDiagnostic } from "../src/why";

const lineLocation = (line: number, column: number, endColumn: number) => ({ line, column, endLine: line, endColumn });

test("why shows the reported line before the code it leads to", () => {
  const source = ["load()", "one", "two", "three", "four", "five", "six", "seven", "render()"].join("\n");

  const diagnostic: Diagnostic = {
    id: "finding",
    rule: "react-luau/no-yield-in-render",
    category: "Render",
    severity: "error",
    message: "render can yield",
    file: "Component.luau",
    location: lineLocation(9, 1, 7),
    highlights: [lineLocation(1, 1, 5)],
  };

  const frame = renderWhyDiagnostic(source, diagnostic, false).split("\n\n")[2];

  expect(frame).toMatch(/> 9 \| render\(\)\n\s+\| \^{6}\n[^]*> 1 \| load\(\)\n\s+\| \^{4}/);
  expect(frame).not.toContain("four");
});
