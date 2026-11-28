import { buildLuauSyntaxTree, type LuauSyntaxTree } from "./luau-syntax";
import { LuauParser } from "./luau-wasm";
import { timeWork } from "./timings";

let parserPromise: Promise<LuauParser> | null = null;
let loadedParser: LuauParser | null = null;

export async function parseLuau(source: string): Promise<LuauSyntaxTree> {
  parserPromise ??= LuauParser.load();
  const parser = await parserPromise;
  loadedParser = parser;

  const output = parser.parse(source);

  return timeWork("Parse/Build tree", () => buildLuauSyntaxTree(source, output));
}

/** Parses without waiting, which works once any file has been parsed in this process */
export function parseLuauIfLoaded(source: string): LuauSyntaxTree | null {
  if (!loadedParser) return null;

  const output = loadedParser.parse(source);

  return timeWork("Parse/Build tree", () => buildLuauSyntaxTree(source, output));
}
