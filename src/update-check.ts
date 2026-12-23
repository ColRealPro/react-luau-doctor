import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import packageJson from "../package.json";
import { cacheBaseDirectory } from "./cache";

export const UPDATE_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000;
const UPDATE_REQUEST_TIMEOUT_MS = 5_000;
const CHANGELOG_URLS = {
  latest: "https://raw.githubusercontent.com/ColRealPro/react-luau-doctor/refs/heads/main/CHANGELOG.md",
  next: "https://raw.githubusercontent.com/ColRealPro/react-luau-doctor/refs/heads/next/CHANGELOG.md",
};

export type UpdateChannel = keyof typeof CHANGELOG_URLS;

export interface AvailableVersion {
  version: string;
  /** The npm tag that has this version */
  tag: UpdateChannel;
}

interface UpdateCache {
  checkedAt: number;
  latest?: string;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface UpdateNotice {
  current: string;
  latest: string;
}

export interface ChangelogRelease {
  version: string;
  notes: string;
}

export function parseUpdateChannel(value: unknown): UpdateChannel | null {
  return value === "latest" || value === "next" ? value : null;
}

// Kept out of the cache folder, since clearing the cache should not move anyone to another channel
function settingsFilename(): string {
  const { LOCALAPPDATA, XDG_CONFIG_HOME, REACT_LUAU_DOCTOR_CACHE_DIR } = process.env;
  const home = os.homedir();
  const directory = REACT_LUAU_DOCTOR_CACHE_DIR
    ?? path.join(
      process.platform === "win32"
        ? LOCALAPPDATA ?? path.join(home, "AppData", "Local")
        : process.platform === "darwin"
          ? path.join(home, "Library", "Application Support")
          : XDG_CONFIG_HOME ?? path.join(home, ".config"),
      "react-luau-doctor",
    );

  return path.join(directory, "settings.json");
}

/** The channel the user picked, otherwise the one the installed version came from */
export function updateChannel(currentVersion: string): UpdateChannel {
  try {
    const saved = parseUpdateChannel(JSON.parse(fs.readFileSync(settingsFilename(), "utf8")).channel);
    if (saved) return saved;
  } catch {
    // Nothing was picked yet
  }

  return parseVersion(currentVersion)?.prerelease.length ? "next" : "latest";
}

export function saveUpdateChannel(channel: UpdateChannel): void {
  const filename = settingsFilename();
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, `${JSON.stringify({ channel })}\n`);
}

function updateCacheFilename(channel: UpdateChannel): string {
  return path.join(cacheBaseDirectory(), channel === "latest" ? "update-check.json" : `update-check-${channel}.json`);
}

function readUpdateCache(channel: UpdateChannel): UpdateCache | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(updateCacheFilename(channel), "utf8")) as Partial<UpdateCache>;
    if (typeof parsed.checkedAt !== "number" || !Number.isFinite(parsed.checkedAt)) return null;
    if (parsed.latest !== undefined && typeof parsed.latest !== "string") return null;
    return {
      checkedAt: parsed.checkedAt,
      latest: parsed.latest,
    };
  } catch {
    return null;
  }
}

function writeUpdateCache(channel: UpdateChannel, cache: UpdateCache): void {
  try {
    const filename = updateCacheFilename(channel);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, `${JSON.stringify(cache)}\n`);
  } catch {
    // Update checks are advisory and should never make the analyzer fail.
  }
}

function parseVersion(value: string): ParsedVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0;
    return left.length === 0 ? 1 : -1;
  }

  const count = Math.max(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : null;
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : null;
    if (leftNumber !== null && rightNumber !== null) return leftNumber < rightNumber ? -1 : 1;
    if (leftNumber !== null) return -1;
    if (rightNumber !== null) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

export function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function updateRegistryUrl(tag: UpdateChannel): string {
  const registry = process.env.REACT_LUAU_DOCTOR_UPDATE_REGISTRY
    ?? process.env.npm_config_registry
    ?? process.env.NPM_CONFIG_REGISTRY
    ?? "https://registry.npmjs.org/";
  const base = registry.endsWith("/") ? registry : `${registry}/`;
  return new URL(`${encodeURIComponent(packageJson.name)}/${tag}`, base).toString();
}

function changelogUrl(tag: UpdateChannel): string {
  return process.env.REACT_LUAU_DOCTOR_CHANGELOG_URL ?? CHANGELOG_URLS[tag];
}

async function fetchTaggedVersion(tag: UpdateChannel): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(updateRegistryUrl(tag), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    // There may be nothing to try out right now
    if (response.status === 404 && tag === "next") return null;
    if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
    const body = await response.json() as { version?: unknown };
    if (typeof body.version !== "string" || compareVersions(body.version, body.version) === null) {
      throw new Error("npm registry returned an invalid package version");
    }
    return body.version;
  } finally {
    clearTimeout(timer);
  }
}

// The next channel also gets stable releases, so nobody on it is left on an old release candidate
async function fetchAvailableVersion(channel: UpdateChannel): Promise<AvailableVersion> {
  const [latest, next] = await Promise.all([fetchTaggedVersion("latest"), channel === "next" ? fetchTaggedVersion("next") : null]);
  if (next && (compareVersions(next, latest!) ?? 0) >= 0) return { version: next, tag: "next" };
  return { version: latest!, tag: "latest" };
}

export function changelogReleasesBetween(markdown: string, currentVersion: string, latestVersion: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = [];
  let active: { version: string; lines: string[] } | null = null;

  const flush = () => {
    if (!active) return;
    const afterCurrent = compareVersions(active.version, currentVersion);
    const atOrBeforeLatest = compareVersions(active.version, latestVersion);
    if (afterCurrent !== null && atOrBeforeLatest !== null && afterCurrent > 0 && atOrBeforeLatest <= 0) {
      releases.push({ version: active.version, notes: active.lines.join("\n").trim() });
    }
    active = null;
  };

  for (const line of markdown.split(/\r?\n/)) {
    if (/^##\s+/.test(line.trim())) {
      flush();
      const match = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s+-.*)?\s*$/.exec(line.trim());
      if (match) active = { version: match[1], lines: [] };
      continue;
    }
    active?.lines.push(line);
  }
  flush();

  releases.sort((left, right) => compareVersions(right.version, left.version) ?? 0);
  return releases;
}

export async function fetchChangelogReleases(currentVersion: string, { version, tag }: AvailableVersion): Promise<ChangelogRelease[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(changelogUrl(tag), {
      headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`changelog returned HTTP ${response.status}`);
    return changelogReleasesBetween(await response.text(), currentVersion, version);
  } finally {
    clearTimeout(timer);
  }
}

export function updateCacheIsStale(channel: UpdateChannel, now = Date.now()): boolean {
  const cache = readUpdateCache(channel);
  return !cache || now - cache.checkedAt >= UPDATE_CHECK_INTERVAL_MS;
}

export async function refreshUpdateCache(channel: UpdateChannel, options: { silent?: boolean; now?: number } = {}): Promise<AvailableVersion | null> {
  const now = options.now ?? Date.now();
  try {
    const available = await fetchAvailableVersion(channel);
    writeUpdateCache(channel, { checkedAt: now, latest: available.version });
    return available;
  } catch (error) {
    const previous = readUpdateCache(channel);
    writeUpdateCache(channel, { checkedAt: now, latest: previous?.latest });
    if (options.silent) return null;
    throw error;
  }
}

export function startBackgroundUpdateRefresh(currentVersion: string): void {
  if (!updateCacheIsStale(updateChannel(currentVersion))) return;
  const script = process.argv[1];
  if (!script) return;
  try {
    const child = spawn(process.execPath, [script, "__update-cache"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    child.unref();
  } catch {
    // A failed advisory update check should never affect a scan.
  }
}

export function getCachedUpdateNotice(currentVersion: string): UpdateNotice | null {
  const cache = readUpdateCache(updateChannel(currentVersion));
  if (!cache?.latest) return null;
  const comparison = compareVersions(cache.latest, currentVersion);
  if (comparison === null || comparison <= 0) return null;
  return { current: currentVersion, latest: cache.latest };
}

export async function checkForUpdatesNow(currentVersion: string, channel: UpdateChannel): Promise<{ available: AvailableVersion; updateAvailable: boolean }> {
  const available = await refreshUpdateCache(channel);
  if (!available) throw new Error("Could not check npm for updates");
  const comparison = compareVersions(available.version, currentVersion);
  if (comparison === null) throw new Error(`Could not compare installed version ${currentVersion} with ${available.version}`);
  return { available, updateAvailable: comparison > 0 };
}
