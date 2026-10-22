import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "packs", "data", "gametests");
const pkgPath = path.join(dir, "package.json");
const configPath = path.join(root, "config.json");
const manifestPath = path.join(root, "packs", "BP", "manifest.json");

const readJson = (p) => {
  const t = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
  return { data: JSON.parse(t), indent: (t.match(/^([ \t]+)"/m) || [, "\t"])[1], eol: t.includes("\r\n") ? "\r\n" : "\n" };
};
const writeJson = (p, { data, indent, eol }) =>
  fs.writeFileSync(p, JSON.stringify(data, null, indent).replace(/\n/g, eol) + eol); // UTF-8 sem BOM
const backup = (p) => { if (!fs.existsSync(p + ".bak")) fs.copyFileSync(p, p + ".bak"); };

const latestPreview = (name) => {
  const time = JSON.parse(execSync(`npm view ${name} time --json`, { encoding: "utf8" }));
  const list = Object.entries(time)
    .filter(([v]) => /-beta\..*-preview\.\d+$/.test(v))
    .sort((a, b) => new Date(b[1]) - new Date(a[1]));
  return list.length ? list[0][0] : null;
};

// 1. Pacotes npm: atualiza os @minecraft/* que ja estao em versao beta
const pkg = readJson(pkgPath);
const plan = { dependencies: [], devDependencies: [] };
for (const field of Object.keys(plan)) {
  for (const [name, range] of Object.entries(pkg.data[field] ?? {})) {
    if (!name.startsWith("@minecraft/") || !/-beta\./.test(range)) continue;
    const latest = latestPreview(name);
    if (latest && range.replace(/^[\^~]/, "") !== latest) plan[field].push(`${name}@${latest}`);
    else console.log(`= ${name}: ${range} (ja esta na ultima)`);
  }
}
for (const [field, flag] of [["dependencies", ""], ["devDependencies", "-D"]]) {
  if (!plan[field].length) continue;
  console.log(`> ${plan[field].join("\n> ")}`);
  execSync(`npm i -E ${flag} --legacy-peer-deps ${plan[field].join(" ")}`, { cwd: dir, stdio: "inherit" });
}

// 2. config.json: o filtro gametests deriva os modulos do package.json
if (fs.existsSync(configPath)) {
  const cfg = readJson(configPath);
  let changed = false;
  for (const profile of Object.values(cfg.data?.regolith?.profiles ?? {})) {
    for (const f of profile.filters ?? []) {
      if (f.filter !== "gametests") continue;
      f.settings ??= {};
      if (f.settings.modules !== "auto" && f.settings.modules !== "auto-dev") {
        f.settings.modules = "auto";
        changed = true;
      }
    }
  }
  if (changed) { backup(configPath); writeJson(configPath, cfg); console.log('config.json: modules -> "auto"'); }
}

// 3. manifest de origem: o filtro injeta os modulos, entao nao ficam fixos aqui
if (fs.existsSync(manifestPath)) {
  const man = readJson(manifestPath);
  const before = man.data.dependencies?.length ?? 0;
  if (before) {
    man.data.dependencies = man.data.dependencies.filter((d) => !d.module_name?.startsWith("@minecraft/"));
    if (man.data.dependencies.length !== before) {
      backup(manifestPath); writeJson(manifestPath, man);
      console.log("manifest.json: removidos modulos @minecraft/* (o filtro injeta no build)");
    }
  }
}
console.log("Pronto. Rode: regolith run bundle");
