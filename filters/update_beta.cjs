#!/usr/bin/env node
"use strict";
/**
 * update_beta.cjs — filtro Regolith (Node.js) que mantém os módulos
 * @minecraft/* (server, server-ui, server-editor, ...) na versão beta mais nova.
 *
 * O que ele faz a cada `regolith run`:
 *   1. Lê o manifest.json (cópia temporária do Regolith) e troca a versão de cada
 *      dependência @minecraft/* para "X.Y.Z-beta".
 *   2. Atualiza package.json + node_modules da raiz do projeto (tipos do TypeScript
 *      no VS Code) para a versão completa do npm, ex.: 2.3.0-beta.1.21.130-stable.
 *   3. Opcional: grava de volta no manifest do código-fonte e ajusta min_engine_version.
 *
 * Se estiver sem internet, avisa e segue o build sem alterar nada.
 *
 * Instalar no projeto (terminal, na raiz do projeto Regolith):
 *   node update_beta.cjs --install          (instala e registra no config.json)
 *   node update_beta.cjs --install --run    (instala e já executa o regolith run)
 *
 * Configurações (config.json -> "settings"):
 *   manifest             manifest dentro do Regolith. Padrão: "BP/manifest.json"
 *   sourceManifest       se definido (ex.: "packs/BP/manifest.json"), também grava no código-fonte
 *   minecraftVersion     ex.: "1.21.130" -> usa a beta dessa versão do jogo (em vez da mais nova)
 *   channel              dist-tag do npm. Padrão: "beta"
 *   syncPackageJson      roda npm install na raiz do projeto. Padrão: true
 *   setMinEngineVersion  ajusta header.min_engine_version pela versão do @minecraft/server. Padrão: false
 *   cacheHours           horas de cache da consulta ao npm. Padrão: 6
 */

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const REGISTRY = "https://registry.npmjs.org";
const TAG = "[update_beta]";

let settings = {};
try {
  settings = JSON.parse(process.argv[2] || "{}");
} catch {
  settings = {};
}

// Regolith define ROOT_DIR; fora dele usamos a pasta atual.
const ROOT = process.env.ROOT_DIR || process.cwd();

const cfg = {
  manifest: "BP/manifest.json",
  sourceManifest: null,
  minecraftVersion: null,
  channel: "beta",
  syncPackageJson: true,
  setMinEngineVersion: false,
  cacheHours: 6,
  ...settings,
};

const cacheFile = path.join(ROOT, ".regolith", "update_beta_cache.json");

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(cache));
  } catch {
    /* cache é opcional */
  }
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function resolveVersion(pkg, cache) {
  const enc = pkg.replace("/", "%2F");
  const key = `${pkg}|${cfg.minecraftVersion || cfg.channel}`;
  const hit = cache[key];
  if (hit && Date.now() - hit.t < cfg.cacheHours * 3600 * 1000) return hit.v;

  let version = null;
  if (cfg.minecraftVersion) {
    const doc = await getJson(`${REGISTRY}/${enc}`, {
      Accept: "application/vnd.npm.install-v1+json",
    });
    const list = Object.keys(doc.versions)
      .filter((v) => v.includes(`-beta.${cfg.minecraftVersion}`))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    version = list[list.length - 1] || null;
  } else {
    const tags = await getJson(`${REGISTRY}/-/package/${enc}/dist-tags`);
    version = tags[cfg.channel] || null;
  }

  if (version) cache[key] = { t: Date.now(), v: version };
  return version;
}

async function main() {
  const manifestPath = path.resolve(cfg.manifest);
  if (!fs.existsSync(manifestPath)) {
    console.warn(`${TAG} manifest não encontrado: ${manifestPath}`);
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const deps = (manifest.dependencies || []).filter(
    (d) => d.module_name && d.module_name.startsWith("@minecraft/")
  );
  if (!deps.length) {
    console.log(`${TAG} nenhuma dependência @minecraft/* no manifest.`);
    return;
  }

  const cache = readCache();
  const found = {}; // módulo -> versão completa do npm
  for (const dep of deps) {
    try {
      const full = await resolveVersion(dep.module_name, cache);
      if (full) found[dep.module_name] = full;
      else console.warn(`${TAG} ${dep.module_name}: sem versão beta disponível, mantido.`);
    } catch (e) {
      console.warn(`${TAG} ${dep.module_name}: falha ao consultar o npm (${e.message}), mantido.`);
    }
  }
  writeCache(cache);

  if (!Object.keys(found).length) return;

  // 1) manifest
  for (const dep of deps) {
    const full = found[dep.module_name];
    if (!full) continue;
    const next = full.split("-beta")[0] + "-beta";
    if (dep.version !== next) {
      console.log(`${TAG} ${dep.module_name}: ${dep.version} -> ${next}`);
      dep.version = next;
    }
  }

  if (cfg.setMinEngineVersion && manifest.header && found["@minecraft/server"]) {
    const m = found["@minecraft/server"].match(/-beta\.(\d+)\.(\d+)\.(\d+)/);
    if (m) manifest.header.min_engine_version = m.slice(1).map(Number);
  }

  const out = JSON.stringify(manifest, null, 2) + "\n";
  fs.writeFileSync(manifestPath, out);

  if (cfg.sourceManifest) {
    const src = path.resolve(ROOT, cfg.sourceManifest);
    if (fs.existsSync(src) && fs.readFileSync(src, "utf8") !== out) {
      fs.writeFileSync(src, out);
      console.log(`${TAG} manifest do código-fonte atualizado: ${cfg.sourceManifest}`);
    }
  }

  // 2) tipos do TypeScript (package.json + node_modules)
  if (cfg.syncPackageJson) {
    const pkgPath = path.join(ROOT, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pj = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const current = { ...pj.dependencies, ...pj.devDependencies };
      const need = Object.entries(found).filter(([name, v]) => current[name] !== v);
      if (need.length) {
        const args = need.map(([name, v]) => `${name}@${v}`).join(" ");
        console.log(`${TAG} npm install ${args}`);
        try {
          execSync(`npm install --save-exact ${args}`, { cwd: ROOT, stdio: "inherit" });
        } catch (e) {
          console.warn(`${TAG} npm install falhou: ${e.message}`);
        }
      }
    }
  }
}

function install() {
  const root = process.cwd();
  const dest = path.join(root, "filters", "update_beta");
  const target = path.join(dest, "update_beta.cjs");
  fs.mkdirSync(dest, { recursive: true });
  if (path.resolve(__filename) !== path.resolve(target)) fs.copyFileSync(__filename, target);
  console.log(`Filtro copiado para ${path.relative(root, target)}`);

  const manual = `
Adicione manualmente no config.json:

  "filterDefinitions": {
    "update_beta": { "runWith": "nodejs", "script": "filters/update_beta/update_beta.cjs" }
  }
  ...e como PRIMEIRO item de "filters" do seu profile:
  { "filter": "update_beta", "settings": {} }
`;

  const cfgPath = path.join(root, "config.json");
  if (!fs.existsSync(cfgPath)) {
    console.warn("config.json não encontrado. Rode na raiz do projeto Regolith." + manual);
    return;
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    console.warn("Não consegui ler o config.json (comentários ou formato fora do padrão)." + manual);
    return;
  }

  const rg = (config.regolith = config.regolith || {});
  rg.filterDefinitions = rg.filterDefinitions || {};
  rg.filterDefinitions.update_beta = {
    runWith: "nodejs",
    script: "filters/update_beta/update_beta.cjs",
  };

  const profileName =
    rg.profiles && (rg.profiles.default ? "default" : Object.keys(rg.profiles)[0]);
  const profile = profileName && rg.profiles[profileName];
  if (!profile) {
    console.warn("Nenhum profile encontrado no config.json." + manual);
    return;
  }
  profile.filters = profile.filters || [];
  if (!profile.filters.some((f) => f.filter === "update_beta")) {
    profile.filters.unshift({ filter: "update_beta", settings: {} });
  }

  fs.copyFileSync(cfgPath, cfgPath + ".bak");
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2) + "\n");
  console.log("config.json atualizado (backup em config.json.bak).");

  if (process.argv.includes("--run")) {
    console.log(`Executando: regolith run ${profileName}\n`);
    try {
      execSync(`regolith run ${profileName}`, { cwd: root, stdio: "inherit" });
    } catch {
      console.warn(
        `\nregolith run falhou ou o regolith não está no PATH. Rode manualmente: regolith run ${profileName}`
      );
    }
  } else {
    console.log(`Pronto. Rode: regolith run ${profileName}`);
  }
}

if (process.argv[2] === "--install") {
  install();
} else {
  main().catch((e) => console.warn(`${TAG} erro: ${e.message}`));
}
