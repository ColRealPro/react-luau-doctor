import fs from "node:fs";
import path from "node:path";
import skillContent from "../skills/react-luau-doctor/SKILL.md" with { type: "text" };

const SKILL_NAME = "react-luau-doctor";
const USAGE = "Usage: react-luau-doctor skill install [--cwd <cwd>]";

export function installSkill(cwd: string): { filename: string; status: "installed" | "updated" | "unchanged" } {
  const filename = path.join(cwd, ".agents", "skills", SKILL_NAME, "SKILL.md");
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(filename, "utf8");
  } catch {}

  if (existing === skillContent) return { filename, status: "unchanged" };

  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, skillContent);
  return { filename, status: existing === null ? "installed" : "updated" };
}

export function runSkillCommand(argv: string[], cwd: string): void {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (argv.length !== 1 || argv[0] !== "install") throw new Error(USAGE);

  const { filename, status } = installSkill(cwd);
  const relative = path.relative(cwd, filename);
  const message = status === "unchanged"
    ? `Skill is already up to date in ${relative}`
    : `${status === "installed" ? "Installed" : "Updated"} skill in ${relative}`;
  process.stdout.write(`${message}\n`);
}
