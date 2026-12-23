import { spawnSync } from "node:child_process";
import readline from "node:readline/promises";
import packageJson from "../package.json";
import { compareVersions } from "../src/update-check";

const REVIEW_SECONDS = 5;

const { name, version } = packageJson;
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

function run(program: string, command: string[], capture = false): string {
  const result = spawnSync(program, command, { encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout ?? "";
}

if (!process.stdin.isTTY) stop("Run this in a terminal, since it asks before publishing");

const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
prompt.on("SIGINT", () => stop("\nNothing was published"));

const kind = (await prompt.question("Release candidate or stable release? (rc/stable): ")).trim().toLowerCase();
if (kind !== "rc" && kind !== "stable") stop("Answer rc or stable. Nothing was published");

const isCandidate = version.includes("-");
if ((kind === "rc") !== isCandidate) {
  stop(`package.json says ${version}, which is a ${isCandidate ? "release candidate" : "stable release"}. Change the version first. Nothing was published`);
}

const tags: Record<string, string> = JSON.parse(run("npm", ["view", name, "dist-tags", "--json"], true));
const isNewest = !tags.next || (compareVersions(version, tags.next) ?? 0) > 0;
if (isCandidate && !isNewest) stop(`next is already on ${tags.next}, which is not older than ${version}. Nothing was published`);

const move = (tag: string, moves: boolean) => {
  const current = tags[tag] ?? "nothing";
  return moves ? `${current} -> ${version}` : `stays on ${current}`;
};
const changed = run("git", ["status", "--porcelain", "--untracked-files=no"], true).trim();
const commit = run("git", ["log", "-1", "--format=%h %s"], true).trim();
const branch = run("git", ["branch", "--show-current"], true).trim();

console.log(`
${dryRun ? "Dry run, nothing will be published" : "About to publish to npm"}

  Package  ${name}
  Version  ${version} (${isCandidate ? "release candidate" : "stable release"})
  latest   ${move("latest", !isCandidate)}
  next     ${move("next", isNewest)}
  Who      ${isCandidate ? "Only people who install next or this exact version" : "Everyone who installs or updates"}
  Code     ${commit} on ${branch || "no branch"}${changed ? "\n\n  WARNING: this also publishes changes you have not committed" : ""}
`);

for (let left = REVIEW_SECONDS; left > 0; left -= 1) {
  process.stdout.write(`\rCheck this is right, you can confirm in ${left}s `);
  await Bun.sleep(1000);
}

// Drops anything typed during the countdown
prompt.write(null, { ctrl: true, name: "e" });
prompt.write(null, { ctrl: true, name: "u" });
process.stdout.write("\r\x1b[K");

const answer = (await prompt.question(`Publish ${version}? (yes/no): `)).trim().toLowerCase();
prompt.close();
if (answer !== "yes") stop("Nothing was published");

run("npm", ["publish", ...(isCandidate ? ["--tag", "next"] : []), ...args]);

// A hotfix leaves next alone while a newer release candidate is out
if (!isCandidate && isNewest && !dryRun) run("npm", ["dist-tag", "add", `${name}@${version}`, "next", ...args]);
