// Regolith filter: gera o contents.json na raiz de cada pack (RP e BP).
// Formato: { "version": 1, "content": [ { "path": "manifest.json" }, ... ] }
// Rode por ULTIMO, depois de qualquer filtro que crie, mova ou apague arquivos,
// e antes de package_mcaddon / export_to_game.
//
// Settings (todos opcionais):
//   packs  : ["RP", "BP"]       packs a processar
//   ignore : ["__brarchive"]    nomes de pasta que ficam fora da lista
//   excludeExtensions : [".mcfunction"]   extensoes que ficam fora da lista
//
// Lista tambem os arquivos que o brarchive_pack moveu para os archives: o indice
// .brarchive_index.json (gravado por ele) traz os caminhos originais.
//
// Chaves ("key") de contents.json ja existentes sao preservadas pelo caminho.

const fs = require("node:fs");
const path = require("node:path");

const settings = JSON.parse(process.argv[2] || "{}");
const packs = settings.packs ?? ["RP", "BP"];
const ignoreDirs = new Set(settings.ignore ?? ["__brarchive"]);
const ignoreFiles = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const excludeExt = (settings.excludeExtensions ?? [".mcfunction"]).map((e) => e.toLowerCase());

// Caminhos dos arquivos que foram para os archives (se o brarchive_pack rodou antes).
const indexFile = path.resolve(".brarchive_index.json");
let archived = {};
if (fs.existsSync(indexFile)) {
  try {
    archived = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  } catch {
    console.warn("[contents] .brarchive_index.json invalido, ignorando");
  }
}

function walk(root, dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoreDirs.has(entry.name)) walk(root, path.join(dir, entry.name), out);
    } else if (!ignoreFiles.has(entry.name)) {
      // Caminho relativo a raiz do pack, sempre com "/".
      out.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join("/"));
    }
  }
}

for (const pack of packs) {
  if (!fs.existsSync(pack)) {
    console.warn(`[contents] pasta "${pack}" nao existe, ignorando`);
    continue;
  }

  const file = path.join(pack, "contents.json");

  // Preserva chaves de criptografia de um contents.json anterior, se houver.
  const keys = new Map();
  if (fs.existsSync(file)) {
    try {
      const old = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
      for (const item of old.content ?? []) if (item.key) keys.set(item.path, item.key);
    } catch {
      // arquivo antigo invalido: sera sobrescrito
    }
  }

  const found = [];
  walk(pack, pack, found);
  found.push(...(archived[pack] ?? []));
  found.push("contents.json");

  // Sem duplicatas e sem as extensoes excluidas (ex.: .mcfunction).
  const paths = [...new Set(found)]
    .filter((p) => !excludeExt.includes(path.extname(p).toLowerCase()))
    .sort();

  const content = paths.map((p) => (keys.has(p) ? { path: p, key: keys.get(p) } : { path: p }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, content }, null, 2) + "\n");
  console.log(`[contents] ${file}: ${content.length} arquivos`);
}

// O indice so serve para este build.
fs.rmSync(indexFile, { force: true });
