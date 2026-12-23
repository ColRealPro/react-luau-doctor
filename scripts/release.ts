import { spawnSync } from "node:child_process";
import packageJson from "../package.json";
import { compareVersions } from "../src/update-check";

const { name, version } = packageJson;
const args = process.argv.slice(2);

function npm(command: string[], capture = false): string {
  const result = spawnSync("npm", command, { encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout ?? "";
}

const tags: Record<string, string> = JSON.parse(npm(["view", name, "dist-tags", "--json"], true));
const isNewest = !tags.next || (compareVersions(version, tags.next) ?? 0) > 0;

if (version.includes("-")) {
  if (!isNewest) {
    console.error(`next is already on ${tags.next}, which is not older than ${version}`);
    process.exit(1);
  }

  npm(["publish", "--tag", "next", ...args]);
} else {
  npm(["publish", ...args]);

  // A hotfix leaves next alone while a newer release candidate is out
  if (!isNewest) console.log(`Left next on ${tags.next}`);
  else if (args.includes("--dry-run")) console.log(`Would move next to ${version}`);
  else npm(["dist-tag", "add", `${name}@${version}`, "next", ...args]);
}
