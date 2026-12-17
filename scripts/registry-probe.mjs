#!/usr/bin/env node
/**
 * Prove the published package works when opencode installs it from the registry.
 *
 * This is the end-to-end check the other scripts cannot make. `publish-probe.mjs`
 * proves the packed tarball survives the published layout, but it names a local
 * `file:` path. Only a registry name exercises the host's own npm install, which
 * is what a user runs when they add the package to `opencode.json`.
 *
 * The script isolates `HOME` and `XDG_CONFIG_HOME`, names the package by its
 * registry spec, boots the TUI, and reads the loader log.
 *
 *   node scripts/registry-probe.mjs           boot and assert
 *   node scripts/registry-probe.mjs --keep    keep the sandbox
 *
 * Environment:
 *   OPENCODE_BIN   opencode binary (default `opencode` on PATH)
 *   REGISTRY_SPEC  package spec (default `<name>@<version>` from package.json)
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const binary = process.env.OPENCODE_BIN ?? "opencode";
const keep = process.argv.includes("--keep");
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const spec = process.env.REGISTRY_SPEC ?? `${manifest.name}@${manifest.version}`;

const failures = [];
function check(name, ok, detail) {
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}`);
  if (!ok && detail) {
    for (const line of String(detail).split("\n").slice(0, 12)) console.log(`         ${line}`);
  }
  if (!ok) failures.push(name);
}

const root = mkdtempSync(join(tmpdir(), "opencode-todo-registry-probe-"));
const home = join(root, "home");
const configDir = join(home, ".config", "opencode");
const work = join(root, "work");
mkdirSync(configDir, { recursive: true });
mkdirSync(work, { recursive: true });
console.log(`probe: spec ${spec}`);
console.log(`probe: sandbox ${root}`);

const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PWD: work };
for (const key of Object.keys(env)) {
  if (key === "OPENCODE" || key.startsWith("OPENCODE_")) delete env[key];
}
env.HOME = home;
env.XDG_CONFIG_HOME = join(home, ".config");
env.PWD = work;

writeFileSync(
  join(work, "opencode.json"),
  `${JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [spec] }, null, 2)}\n`,
);
writeFileSync(
  join(configDir, "cli.json"),
  `${JSON.stringify(
    { $schema: "https://opencode.ai/v2/cli.json", session: { sidebar: "show" }, plugins: [spec] },
    null,
    2,
  )}\n`,
);

const logPath = join(root, "tui.log");
const tui = spawn(
  "script",
  ["-qec", `stty cols 200 rows 50 2>/dev/null; ${binary} --standalone --print-logs --log-level debug`, logPath],
  { cwd: work, env, stdio: "ignore" },
);

const deadline = Date.now() + 120_000;
let log = "";
while (Date.now() < deadline) {
  log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  if (/stage=setup plugin=opencode-todo\.sidebar/.test(log)) break;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}
tui.kill("SIGKILL");
await new Promise((resolve) => setTimeout(resolve, 400));

const entrypoints = [...new Set([...log.matchAll(/entrypoint=(\S+)/g)].map((m) => m[1]))];
const setups = [...new Set([...log.matchAll(/stage=setup plugin=(\S+)/g)].map((m) => m[1]))];
const problems = [
  ...new Set(
    [
      ...log.matchAll(
        /entrypoint not found|Cannot find package|ERR_MODULE_NOT_FOUND|no server or TUI entrypoint|NpmInstallFailedError|SyntaxError|Unexpected token/gi,
      ),
    ].map((m) => m[0]),
  ),
];

console.log("\nTUI log");
console.log(`  entrypoints: ${entrypoints.map((e) => e.replace(root, ".")).join(", ") || "(none)"}`);
console.log(`  setups: ${setups.filter((s) => !s.startsWith("opencode.")).join(", ") || "(none)"}`);
console.log(`  problems: ${problems.join(" | ") || "(none)"}`);

const installed = join(configDir, "node_modules", ...manifest.name.split("/"));
check("the host installed the package from the registry", existsSync(installed), installed);
check(
  "the server entrypoint resolved from the installed package",
  entrypoints.some((e) => e.includes(`${manifest.name}/dist/index.mjs`)),
  entrypoints.join("\n"),
);
check(
  "the TUI entrypoint resolved to the built file",
  entrypoints.some((e) => e.includes(`${manifest.name}/dist/tui.mjs`)),
  entrypoints.join("\n"),
);
check("the TUI entrypoint ran its setup", setups.includes("opencode-todo.sidebar"), setups.join("\n"));
check("no install, resolution, or syntax problem was reported", problems.length === 0, problems.join("\n"));

if (keep) console.log(`\nprobe: kept ${root}`);
else rmSync(root, { recursive: true, force: true });

console.log("");
if (failures.length === 0) {
  console.log("registry probe: all checks passed");
  process.exit(0);
}
console.log(`registry probe: ${failures.length} failed -> ${failures.join(", ")}`);
process.exit(1);
