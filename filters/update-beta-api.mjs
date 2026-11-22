#!/usr/bin/env node
/**
 * update-beta-api.mjs — atualiza os módulos @minecraft/* para a versão beta mais nova.
 * Independente do Regolith: mexe só em package.json (tipos do VS Code) e no manifest.json.
 *
 *   package.json   -> "@minecraft/server": "^2.13.0-beta.1.26.70-preview.24"  (mantém ^ ou ~)
 *   manifest.json  -> dependencies: { module_name, version: "2.13.0-beta" }
 *   (opcional) config.json do Regolith -> "@minecraft/server@2.13.0-beta" do filtro gametests
 *
 * Coloque em scripts/ e rode na raiz do projeto:
 *   node scripts/update-beta-api.mjs
 *
 * Opções:
 *   --preview | --stable   escolhe o tipo de build (por padrão é deduzido da versão atual do
 *                          @minecraft/server no package.json: "-preview" ou "-stable")
 *   --mc 1.26.70           fixa na beta dessa versão do jogo (em vez da mais nova)
 *   --manifest <caminho>   manifest do BP (padrão: packs/BP/manifest.json, BP/manifest.json, manifest.json)
 *   --config [caminho]     também atualiza as listas "modules" do config.json do Regolith
 *   --no-install           não roda a instalação (bun/pnpm/yarn/npm)
 *   --dry-run              só mostra o que mudaria
 *
 * Requer Node 18+ (fetch nativo).
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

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
const mc = val("--mc");
let channel = has("--preview") ? "preview" : has("--stable") ? "stable" : null;
const configArg = has("--config") ? val("--config") || "config.json" : null;

const RE_PKG = /("(@minecraft\/[a-z0-9-]+)"\s*:\s*")([^"]*)(")/g;
const RE_MANIFEST_A =
  /("module_name"\s*:\s*"(@minecraft\/[a-z0-9-]+)"\s*,\s*"version"\s*:\s*")([^"]*)(")/g;
const RE_MANIFEST_B =
  /("version"\s*:\s*")([^"]*)("\s*,\s*"module_name"\s*:\s*"(@minecraft\/[a-z0-9-]+)")/g;
const RE_CONFIG = /"(@minecraft\/[a-z0-9-]+)@([^"]+)"/g;

const readText = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
const short = (full) => full.split("-beta")[0] + "-beta"; // 2.13.0-beta.1.26.70-preview.24 -> 2.13.0-beta
const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true });

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} em ${url}`);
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

function detectInstaller() {
  const has = (f) => fs.existsSync(path.join(root, f));
  if (has("bun.lock") || has("bun.lockb")) return "bun install";
  if (has("pnpm-lock.yaml")) return "pnpm install";
  if (has("yarn.lock")) return "yarn install";
  return "npm install";
}

async function main() {
  const pkgPath = path.join(root, "package.json");
  const pkgText = readText(pkgPath);

  const manifestPath = val("--manifest")
    ? path.resolve(root, val("--manifest"))
    : ["packs/BP/manifest.json", "BP/manifest.json", "manifest.json"]
        .map((p) => path.join(root, p))
        .find((p) => fs.existsSync(p));
  const manifestText = readText(manifestPath);

  const configPath = configArg ? path.resolve(root, configArg) : null;
  const configText = readText(configPath);

  if (pkgText === null && manifestText === null && configText === null) {
    console.error("Nenhum package.json nem manifest.json encontrado. Rode na raiz do projeto.");
    process.exit(1);
  }

  // tipo de build deduzido da versão atual do @minecraft/server
  if (!channel && pkgText) {
    const m = pkgText.match(/"@minecraft\/server"\s*:\s*"([^"]*)"/);
    if (m && m[1].includes("-preview")) channel = "preview";
    else if (m && m[1].includes("-stable")) channel = "stable";
  }

  // 1) módulos usados
  const names = new Set();
  if (pkgText) for (const m of pkgText.matchAll(RE_PKG)) names.add(m[2]);
  if (manifestText) {
    for (const m of manifestText.matchAll(RE_MANIFEST_A)) names.add(m[2]);
    for (const m of manifestText.matchAll(RE_MANIFEST_B)) names.add(m[4]);
  }
  if (configText) for (const m of configText.matchAll(RE_CONFIG)) names.add(m[1]);
  if (!names.size) {
    console.log("Nenhum módulo @minecraft/* encontrado.");
    return;
  }

  // 2) versões no npm (módulos sem beta, como vanilla-data, são ignorados)
  console.log(
    `Buscando no npm (${mc ? `jogo ${mc}, ` : ""}${channel || "beta mais nova"})...`
  );
  const found = {};
  for (const name of names) {
    try {
      const v = await resolveFull(name);
      if (v && v.includes("-beta")) found[name] = v;
      else console.log(`  - ${name}: sem versão beta correspondente, mantido`);
    } catch (e) {
      console.warn(`  ! ${name}: falha ao consultar o npm (${e.message}), mantido`);
    }
  }
  if (!Object.keys(found).length) {
    console.error("\nNenhuma versão obtida (sem internet?). Nada foi alterado.");
    process.exit(1);
  }

  // 3) aplicar sem mexer na formatação
  const log = new Set();
  const note = (where, name, from, to) => log.add(`  ${where}: ${name}  ${from} -> ${to}`);

  const newPkg =
    pkgText &&
    pkgText.replace(RE_PKG, (all, pre, name, spec, post) => {
      const full = found[name];
      if (!full || !/^[\^~]?\d/.test(spec)) return all;
      const to = spec.match(/^[\^~]?/)[0] + full;
      if (to === spec) return all;
      note("package.json", name, spec, to);
      return pre + to + post;
    });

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

  if (!log.size) console.log("\nTudo já está na versão mais nova.");
  else console.log(`\n${dryRun ? "Mudaria" : "Atualizando"}:\n${[...log].join("\n")}`);

  if (!dryRun) {
    if (pkgText && newPkg !== pkgText) fs.writeFileSync(pkgPath, newPkg);
    if (manifestText && newManifest !== manifestText) fs.writeFileSync(manifestPath, newManifest);
    if (configText && newConfig !== configText) fs.writeFileSync(configPath, newConfig);

    if (pkgText && newPkg !== pkgText && !noInstall) {
      const cmd = detectInstaller();
      console.log(`\n> ${cmd}`);
      try {
        execSync(cmd, { cwd: root, stdio: "inherit" });
      } catch (e) {
        console.warn(`! ${cmd} falhou: ${e.message}`);
      }
    }
    if (log.size) console.log("\nNo VS Code: Ctrl+Shift+P > TypeScript: Restart TS Server");
  }

  // aviso útil para quem usa Regolith + gametests
  if (!configArg) {
    const cfg = readText(path.join(root, "config.json"));
    if (cfg && RE_CONFIG.test(cfg)) {
      console.log(
        '\nObs.: o config.json tem versões fixas em "modules" (filtro gametests). Use --config para atualizar também.'
      );
    }
  }
}

main().catch((e) => {
  console.error(`Erro: ${e.message}`);
  process.exit(1);
});
