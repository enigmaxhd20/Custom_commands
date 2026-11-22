/**
 * update-beta-api.mjs - keeps @minecraft/* modules on the newest beta
 * (every package.json found in the project, manifest.json and, with --config,
 * the Regolith config.json).
 * Usage: node scripts/update-beta-api.mjs [--dry-run] [--mc 1.26.70] [--preview|--stable]
 *        [--config] [--manifest <path>] [--no-install] [--no-scan]
 * Automatic mode: --setup (once), --auto, --force. Requires Node 18+.
 *
 * Scan: every package.json under the project root is updated (depth <= 6),
 * skipping node_modules, .git, .regolith, .deno, dist, build, out, .vscode.
 * Use --no-scan to update only the root package.json.
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REGISTRY = "https://registry.npmjs.org";
const args = process.argv.slice(2);
const has = (n) => args.includes(n);
const val = (n) => {
  const i = args.indexOf(n);
  const v = args[i + 1];
  return i >= 0 && v && !v.startsWith("--") ? v : null;
};

const root = process.cwd();
const dryRun = has("--dry-run");
const noInstall = has("--no-install");
const noScan = has("--no-scan");
const mc = val("--mc");
let channel = has("--preview") ? "preview" : has("--stable") ? "stable" : null;
const configArg = has("--config") ? val("--config") || "config.json" : null;
const auto = has("--auto");
const force = has("--force");
const setup = has("--setup");

const RE_PKG = /("(@minecraft\/[a-z0-9-]+)"\s*:\s*")([^"]*)(")/g;
const RE_MANIFEST_A =
  /("module_name"\s*:\s*"(@minecraft\/[a-z0-9-]+)"\s*,\s*"version"\s*:\s*")([^"]*)(")/g;
const RE_MANIFEST_B =
  /("version"\s*:\s*")([^"]*)("\s*,\s*"module_name"\s*:\s*"(@minecraft\/[a-z0-9-]+)")/g;
const RE_CONFIG = /"(@minecraft\/[a-z0-9-]+)@([^"]+)"/g;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".regolith",
  ".deno",
  "dist",
  "build",
  "out",
  ".vscode",
]);
const MAX_DEPTH = 6;

const readText = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
const rel = (p) => path.relative(root, p) || path.basename(p);
const short = (full) => full.split("-beta")[0] + "-beta"; // 2.13.0-beta.1.26.70-preview.24 -> 2.13.0-beta
const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true });

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function resolveFull(pkg) {
  const enc = pkg.replace("/", "%2F");
  if (!mc && !channel) {
    const tags = await getJson(`${REGISTRY}/-/package/${enc}/dist-tags`);
    return tags.beta || null;
  }
  const doc = await getJson(`${REGISTRY}/${enc}`, {
    Accept: "application/vnd.npm.install-v1+json",
  });
  let list = Object.keys(doc.versions).filter((v) => v.includes("-beta."));
  if (mc) list = list.filter((v) => v.includes(`-beta.${mc}-`));
  if (channel) list = list.filter((v) => v.includes(`-${channel}`));
  list.sort(cmp);
  return list[list.length - 1] || null;
}

/** Package manager for a directory; falls back to the root's, then npm. */
function detectInstaller(dir) {
  for (const base of dir === root ? [root] : [dir, root]) {
    const exists = (f) => fs.existsSync(path.join(base, f));
    if (exists("bun.lock") || exists("bun.lockb")) return "bun install";
    if (exists("pnpm-lock.yaml")) return "pnpm install";
    if (exists("yarn.lock")) return "yarn install";
    if (exists("package-lock.json")) return "npm install";
  }
  return "npm install";
}

/** Every package.json under dir that depends on @minecraft/* modules. */
function findPackageJsons(dir, depth = 0, acc = []) {
  if (depth > MAX_DEPTH) return acc;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) findPackageJsons(full, depth + 1, acc);
    } else if (e.name === "package.json") {
      const text = readText(full);
      if (text && /"@minecraft\/[a-z0-9-]+"\s*:/.test(text)) acc.push({ file: full, text });
    }
  }
  return acc;
}

const STAMP = path.join(root, "node_modules", ".mc-beta-stamp");
const CHECK_EVERY_MS = 12 * 3600 * 1000;
const readStamp = () => {
  try {
    return Number(fs.readFileSync(STAMP, "utf8"));
  } catch {
    return 0;
  }
};
const writeStamp = () => {
  try {
    fs.mkdirSync(path.dirname(STAMP), { recursive: true });
    fs.writeFileSync(STAMP, String(Date.now()));
  } catch {
    /* optional */
  }
};

// options that get saved into the automatic commands
function passthrough() {
  const out = [];
  if (mc) out.push("--mc", mc);
  if (has("--preview")) out.push("--preview");
  if (has("--stable")) out.push("--stable");
  if (configArg) out.push("--config", configArg);
  if (val("--manifest")) out.push("--manifest", val("--manifest"));
  if (noInstall) out.push("--no-install");
  if (noScan) out.push("--no-scan");
  return out.join(" ");
}

function runSetup() {
  if (dryRun) {
    console.log("(dry-run) --setup writes nothing.");
    return;
  }
  const self = fileURLToPath(import.meta.url);
  const dest = path.join(root, "scripts", "update-beta-api.mjs");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (path.resolve(self) !== path.resolve(dest)) fs.copyFileSync(self, dest);
  console.log("OK  scripts/update-beta-api.mjs");

  const extra = passthrough();
  const base = "node scripts/update-beta-api.mjs";

  // scripts in package.json
  const pkgPath = path.join(root, "package.json");
  const pkgText = readText(pkgPath);
  if (pkgText) {
    try {
      const pj = JSON.parse(pkgText);
      const indent = (pkgText.match(/^([ \t]+)"/m) || [null, "  "])[1];
      pj.scripts = pj.scripts || {};
      pj.scripts["mc:beta"] = `${base} ${extra}`.trim();
      pj.scripts["mc:auto"] = `${base} --auto ${extra}`.trim();
      fs.writeFileSync(
        pkgPath,
        JSON.stringify(pj, null, indent) + (pkgText.endsWith("\n") ? "\n" : "")
      );
      console.log('OK  package.json: scripts "mc:beta" and "mc:auto"');
    } catch (e) {
      console.warn(`!   could not edit package.json (${e.message})`);
    }
  }

  // VS Code task that runs when the folder is opened
  const task = {
    label: "Update Minecraft Beta API",
    type: "shell",
    command: `${base} --auto ${extra}`.trim(),
    runOptions: { runOn: "folderOpen" },
    presentation: { reveal: "silent", panel: "shared", close: true },
    problemMatcher: [],
  };
  const tasksPath = path.join(root, ".vscode", "tasks.json");
  const tText = readText(tasksPath);
  let tasks = { version: "2.0.0", tasks: [] };
  let ok = true;
  if (tText) {
    try {
      tasks = JSON.parse(tText);
    } catch {
      ok = false;
    }
  }
  if (ok) {
    tasks.tasks = tasks.tasks || [];
    const i = tasks.tasks.findIndex(
      (t) => t.label === task.label || t.label === "Atualizar Minecraft Beta API"
    );
    if (i >= 0) tasks.tasks[i] = task;
    else tasks.tasks.push(task);
    fs.mkdirSync(path.dirname(tasksPath), { recursive: true });
    fs.writeFileSync(tasksPath, JSON.stringify(tasks, null, 2) + "\n");
    console.log("OK  .vscode/tasks.json: task that runs when the project is opened");
  } else {
    console.warn(
      "!   .vscode/tasks.json has comments; add this task manually:\n" +
        JSON.stringify(task, null, 2)
    );
  }

  console.log(
    '\nThe first time, VS Code asks whether automatic tasks may run: click "Allow and Run".\n' +
      "If it does not ask: Ctrl+Shift+P > Tasks: Manage Automatic Tasks in Folder > Allow Automatic Tasks.\n" +
      "Running the first update now...\n"
  );
}

async function main() {
  if (auto && !force && !dryRun && Date.now() - readStamp() < CHECK_EVERY_MS) {
    console.log("[mc-beta] checked less than 12h ago, skipping (use --force to override).");
    return;
  }

  // every package.json that uses @minecraft/* (root only with --no-scan)
  const rootPkgPath = path.join(root, "package.json");
  const pkgFiles = noScan
    ? [rootPkgPath]
        .map((file) => ({ file, text: readText(file) }))
        .filter((p) => p.text !== null)
    : findPackageJsons(root);

  const manifestPath = val("--manifest")
    ? path.resolve(root, val("--manifest"))
    : ["packs/BP/manifest.json", "BP/manifest.json", "manifest.json"]
        .map((p) => path.join(root, p))
        .find((p) => fs.existsSync(p));
  const manifestText = readText(manifestPath);

  const configPath = configArg ? path.resolve(root, configArg) : null;
  const configText = readText(configPath);

  if (!pkgFiles.length && manifestText === null && configText === null) {
    console.error("No package.json or manifest.json found. Run this from the project root.");
    process.exit(1);
  }

  if (pkgFiles.length > 1 || (pkgFiles.length === 1 && pkgFiles[0].file !== rootPkgPath)) {
    console.log(`package.json files: ${pkgFiles.map((p) => rel(p.file)).join(", ")}`);
  }

  // build type inferred from the current @minecraft/server version
  if (!channel) {
    for (const { text } of pkgFiles) {
      const m = text.match(/"@minecraft\/server"\s*:\s*"([^"]*)"/);
      if (m && m[1].includes("-preview")) {
        channel = "preview";
        break;
      }
      if (m && m[1].includes("-stable")) {
        channel = "stable";
        break;
      }
    }
  }

  // 1) modules in use
  const names = new Set();
  for (const { text } of pkgFiles) for (const m of text.matchAll(RE_PKG)) names.add(m[2]);
  if (manifestText) {
    for (const m of manifestText.matchAll(RE_MANIFEST_A)) names.add(m[2]);
    for (const m of manifestText.matchAll(RE_MANIFEST_B)) names.add(m[4]);
  }
  if (configText) for (const m of configText.matchAll(RE_CONFIG)) names.add(m[1]);
  if (!names.size) {
    console.log("No @minecraft/* modules found.");
    return;
  }

  // 2) versions on npm (modules without a beta, like vanilla-data, are ignored)
  console.log(
    `Checking npm (${mc ? `game ${mc}, ` : ""}${channel || "newest beta"})...`
  );
  const found = {};
  for (const name of names) {
    try {
      const v = await resolveFull(name);
      if (v && v.includes("-beta")) found[name] = v;
      else console.log(`  - ${name}: no matching beta version, kept`);
    } catch (e) {
      console.warn(`  ! ${name}: failed to query npm (${e.message}), kept`);
    }
  }
  if (!Object.keys(found).length) {
    console.error("\nNo versions retrieved (offline?). Nothing was changed.");
    process.exit(auto ? 0 : 1);
  }
  if ((auto || setup) && !dryRun) writeStamp();

  // 3) apply without touching the formatting
  const log = new Set();
  const note = (where, name, from, to) => log.add(`  ${where}: ${name}  ${from} -> ${to}`);

  const pkgChanges = []; // { file, text, newText }
  for (const { file, text } of pkgFiles) {
    const where = rel(file);
    const newText = text.replace(RE_PKG, (all, pre, name, spec, post) => {
      const full = found[name];
      if (!full || !/^[\^~]?\d/.test(spec)) return all;
      const to = spec.match(/^[\^~]?/)[0] + full;
      if (to === spec) return all;
      note(where, name, spec, to);
      return pre + to + post;
    });
    if (newText !== text) pkgChanges.push({ file, text, newText });
  }

  const bump = (where, name, ver) => {
    const to = short(found[name]);
    if (to !== ver) note(where, name, ver, to);
    return to;
  };

  const newManifest =
    manifestText &&
    manifestText
      .replace(RE_MANIFEST_A, (all, pre, name, ver, post) =>
        found[name] ? pre + bump("manifest", name, ver) + post : all
      )
      .replace(RE_MANIFEST_B, (all, pre, ver, post, name) =>
        found[name] ? pre + bump("manifest", name, ver) + post : all
      );

  const newConfig =
    configText &&
    configText.replace(RE_CONFIG, (all, name, ver) =>
      found[name] ? `"${name}@${bump("config.json", name, ver)}"` : all
    );

  if (!log.size) console.log("\nEverything is already on the newest version.");
  else console.log(`\n${dryRun ? "Would change" : "Updating"}:\n${[...log].join("\n")}`);

  if (!dryRun) {
    for (const { file, newText } of pkgChanges) fs.writeFileSync(file, newText);
    if (manifestText && newManifest !== manifestText) fs.writeFileSync(manifestPath, newManifest);
    if (configText && newConfig !== configText) fs.writeFileSync(configPath, newConfig);

    // install in every folder whose package.json changed
    if (!noInstall) {
      for (const { file } of pkgChanges) {
        const dir = path.dirname(file);
        const cmd = detectInstaller(dir);
        console.log(`\n> ${cmd}  (${rel(dir) === "" ? "." : rel(dir)})`);
        try {
          execSync(cmd, { cwd: dir, stdio: "inherit" });
        } catch (e) {
          console.warn(`! ${cmd} failed in ${rel(dir) || "."}: ${e.message}`);
        }
      }
    }
    if (log.size) console.log("\nIn VS Code: Ctrl+Shift+P > TypeScript: Restart TS Server");
  }

  // useful notice for Regolith + gametests users
  if (!configArg) {
    const cfg = readText(path.join(root, "config.json"));
    if (cfg && cfg.match(RE_CONFIG)) {
      console.log(
        '\nNote: config.json has pinned versions in "modules" (gametests filter). Use --config to update them too.'
      );
    }
  }
}

(async () => {
  if (setup) runSetup();
  await main();
})().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(auto ? 0 : 1);
});
