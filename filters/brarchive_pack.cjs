// Regolith filter: packs the RP and BP into .brarchive files following the BEPack method
// (https://github.com/XiaoYangx666/BEPack).
// Run AFTER strip_bom / meta_gen / gametests and BEFORE generate_contents /
// package_mcaddon / export_to_game.
//
// Rules:
//  1. REGISTRY folders (entities, items, blocks, recipes, models, biomes, item_catalog,
//     entity, dimensions, trading, spawn_rules, animation_controllers,
//     animations, attachables, render_controllers, particles, fogs, block_culling,
//     lighting, ui): fully archived, and the loose files are removed.
//     (ui/_global_variables.json stays loose; see "keepFiles".)
//  2. PATH-ADDRESSED folders (loot_tables, texts, textures, sounds,
//     font, materials): archived fully too (pathAddressedMode "full", default) or, with
//     "stub", the real files stay loose and the archive only holds empty name stubs.
//     "functions" (.mcfunction) and "structures" are never archived and stay loose.
//  3. Each directory becomes one .brarchive mirroring the tree:
//       items/a.json         -> __brarchive/items.brarchive
//       items/armas/b.json   -> __brarchive/items/armas.brarchive
//  4. SUBPACKS: every folder inside <pack>/subpacks/ (e.g. RP/subpacks/wt) is treated as
//     its own pack root. It gets its own __brarchive folder
//     (RP/subpacks/wt/__brarchive) holding ONLY that subpack's resources, so each
//     subpack stays self-contained.
//  5. The pack's manifest.json receives header.pack_optimization_version. According to
//     BEPack, this field is what makes the game read the archives.
//
// Cleanup: nothing is left behind on export. The temporary staging folder lives in the
// OS temp directory (not in the project) and is always deleted, even on error. Folders
// left empty after archiving are pruned, and any file left loose inside an archived
// folder is removed from the export. The only extra file is .brarchive_index.json,
// which generate_contents needs to read. Files archived from subpacks are listed there
// under the main pack key with a "subpacks/<name>/..." prefix.
//
// WARNING: only game versions that understand __brarchive (1.26.40+) see what went into
// the archives. Older versions only see the folders that stayed loose.
//
// Settings (all optional):
//   packs                    : ["RP", "BP"]
//   registry                 : [...]  fully archived folders
//   pathAddressed            : [...]  path-addressed folders
//   pathAddressedMode        : "full" (default) | "stub"
//   keepFiles                : [...]  files (relative to the pack/subpack root) kept loose
//   subpacks                 : true (default) | false  also archive inside subpack folders
//   subpacksDir              : "subpacks"  folder (inside each pack) that holds the subpacks
//   optimizationVersion      : "0.1.0" value written to the manifest (false = do not write)
//   dedup                    : true|false
//
// Binary: environment variable BRARCHIVE_BIN (full path to brarchive.exe)
//         or "brarchive" on the PATH.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const settings = JSON.parse(process.argv[2] || '{}');
const packs = settings.packs ?? ['RP', 'BP'];
const dedup = settings.dedup === true;
const optVersion =
  settings.optimizationVersion === undefined
    ? '0.1.0'
    : settings.optimizationVersion;
const bin = process.env.BRARCHIVE_BIN || 'brarchive';
const doSubpacks = settings.subpacks !== false;
const subpacksDir = settings.subpacksDir ?? 'subpacks';

const registry = settings.registry ?? [
  'entities',
  'items',
  'blocks',
  'recipes',
  'models',
  'biomes',
  'item_catalog',
  'entity',
  'dimensions',
  'trading',
  'spawn_rules',
  'feature_rules',
  'feature',
  'shapes',
  // RP resources
  'animation_controllers',
  'animations',
  'attachables',
  'render_controllers',
  'particles',
  'fogs',
  'block_culling',
  'lighting',
  'ui',
];

// Files (relative to the pack/subpack root) that stay loose even inside an archived folder.
// The community converter also leaves ui/_global_variables.json out.
const keepFiles = settings.keepFiles ?? ['ui/_global_variables.json'];
// How path-addressed folders are handled:
//   "full" (default): archived completely and the loose originals/folders are removed,
//                     so nothing that was archived is exported.
//   "stub"          : original BEPack behavior, real files stay loose with empty stubs.
const pathMode = settings.pathAddressedMode === 'stub' ? 'stub' : 'full';
// "functions" (.mcfunction) and "structures" are NOT archived: they stay loose.
const pathAddressed = settings.pathAddressed ?? [
  'loot_tables',
  'texts',
  'textures',
  'sounds',
  'font',
];

const indexFile = path.resolve('.brarchive_index.json');

// Original paths of the files moved into archives (read by generate_contents).
const archived = {};
// Roots (packs or subpacks) that received at least one archive.
const madeArchive = new Set();

// Where archiveDir records the original paths of the root being processed.
let indexKey = '';
let indexPrefix = '';

// Fail early with a clear message if the binary is not found.
try {
  execFileSync(bin, ['--help'], { stdio: 'ignore' });
} catch (err) {
  console.error(
    `[brarchive] could not run "${bin}". ` +
      `Set BRARCHIVE_BIN to the full path of brarchive.exe or add it to the PATH.`,
  );
  process.exit(1);
}

// Staging folder in the OS temp directory, so nothing is left in the project.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brarchive-'));

// Recursively removes empty directories (including the given one).
function pruneEmpty(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmpty(path.join(dir, e.name));
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

// Removes every empty folder directly under root (except __brarchive), at any depth.
function sweepEmpty(root) {
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== '__brarchive')
      pruneEmpty(path.join(root, e.name));
  }
}

// mode "full": archives the files and removes the originals.
// mode "stub": archives only the names (empty files) and keeps the originals.
// `pack` is the root being processed: a main pack (RP) or a subpack (RP/subpacks/wt).
function archiveDir(pack, rel, mode) {
  const src = path.join(pack, rel);
  const entries = fs
    .readdirSync(src, { withFileTypes: true })
    .filter((e) => e.name !== '__brarchive');
  // Resolve symlinks/junctions too, so a linked folder is not silently skipped.
  const kind = (e) => {
    if (!e.isSymbolicLink())
      return e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other';
    try {
      const st = fs.statSync(path.join(src, e.name));
      return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    } catch {
      return 'other';
    }
  };
  const files = entries
    .filter((e) => kind(e) === 'file')
    .map((e) => e.name)
    .filter(
      (name) =>
        mode === 'stub' ||
        !keepFiles.includes(path.join(rel, name).split(path.sep).join('/')),
    );
  const subdirs = entries.filter((e) => kind(e) === 'dir').map((e) => e.name);

  if (files.length > 0) {
    // Builds a temporary folder with only the files at the root of this directory.
    const stage = path.join(workRoot, 'stage', pack, rel);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    for (const f of files) {
      if (mode === 'stub') fs.writeFileSync(path.join(stage, f), '');
      else fs.copyFileSync(path.join(src, f), path.join(stage, f));
    }

    const out = path.join(pack, '__brarchive', `${rel}.brarchive`);
    fs.mkdirSync(path.dirname(out), { recursive: true });

    const args = ['encode', stage, out];
    if (dedup) args.push('--dedup');
    execFileSync(bin, args, { stdio: 'inherit' });

    // Safety check: only touch the originals if the archive has every entry.
    const listed = execFileSync(bin, ['list', out], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((l) => l.trim()).length;

    if (listed < files.length) {
      console.warn(
        `[brarchive] ${src}: the archive has ${listed} entries but the folder has ${files.length} files. ` +
          `Keeping the files loose.`,
      );
      fs.rmSync(out, { force: true });
    } else {
      madeArchive.add(pack);
      if (mode === 'full') {
        for (const f of files) fs.rmSync(path.join(src, f), { force: true });
        (archived[indexKey] ??= []).push(
          ...files.map(
            (f) => indexPrefix + path.join(rel, f).split(path.sep).join('/'),
          ),
        );
      }
      console.log(
        `[brarchive] ${src} -> ${out} (${files.length} files, ${mode === 'full' ? 'full' : 'names only'})`,
      );
    }
  }

  for (const d of subdirs) archiveDir(pack, path.join(rel, d), mode);
}

function setOptimizationVersion(pack) {
  const file = path.join(pack, 'manifest.json');
  if (!fs.existsSync(file)) {
    console.warn(
      `[brarchive] ${file} does not exist, could not write pack_optimization_version`,
    );
    return;
  }
  try {
    const json = JSON.parse(
      fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''),
    );
    json.header = json.header ?? {};
    json.header.pack_optimization_version = optVersion;
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
    console.log(
      `[brarchive] ${file}: pack_optimization_version = ${JSON.stringify(optVersion)}`,
    );
  } catch (err) {
    console.warn(
      `[brarchive] could not read ${file} (${err.message}). Add the field by hand.`,
    );
  }
}

// Archives one root. `root` is a main pack ("RP") or a subpack folder ("RP/subpacks/wt").
// Each root gets its own __brarchive with only its own resources.
function processRoot(root, key, prefix) {
  indexKey = key;
  indexPrefix = prefix;

  for (const name of registry) {
    const dir = path.join(root, name);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      archiveDir(root, name, 'full');
      // Remove any folder left empty after moving everything into the archive.
      pruneEmpty(dir);
    }
  }
  for (const name of pathAddressed) {
    const dir = path.join(root, name);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      archiveDir(root, name, pathMode);
      if (pathMode === 'full') pruneEmpty(dir);
    }
  }

  // Sweep: remove every empty folder in this root (except __brarchive), at any depth.
  sweepEmpty(root);

  // Audit: anything still loose inside a fully archived folder is not exported.
  const fullNames = [
    ...registry,
    ...(pathMode === 'full' ? pathAddressed : []),
  ];
  const leftovers = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else leftovers.push(p);
    }
  };
  for (const name of fullNames) {
    const dir = path.join(root, name);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) walk(dir);
  }
  for (const p of leftovers) {
    const rel = path.relative(root, p).split(path.sep).join('/');
    if (keepFiles.includes(rel)) continue;
    console.warn(`[brarchive] not archived, removing from export: ${p}`);
    fs.rmSync(p, { force: true });
  }
  // Remove folders emptied by the step above.
  sweepEmpty(root);
}

try {
  for (const pack of packs) {
    if (!fs.existsSync(pack)) {
      console.warn(`[brarchive] folder "${pack}" does not exist, skipping`);
      continue;
    }

    // Main pack.
    processRoot(pack, pack, '');
    if (optVersion && madeArchive.has(pack)) setOptimizationVersion(pack);

    // Subpacks: each folder inside <pack>/<subpacksDir> is its own root with its own
    // __brarchive (e.g. RP/subpacks/wt/__brarchive), containing only its own resources.
    const subRoot = path.join(pack, subpacksDir);
    if (
      doSubpacks &&
      fs.existsSync(subRoot) &&
      fs.statSync(subRoot).isDirectory()
    ) {
      for (const e of fs.readdirSync(subRoot, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === '__brarchive') continue;
        const sub = path.join(subRoot, e.name);
        console.log(`[brarchive] subpack: ${sub}`);
        processRoot(sub, pack, `${subpacksDir}/${e.name}/`);
      }
    }
  }

  fs.writeFileSync(indexFile, JSON.stringify(archived, null, 2));
} finally {
  // Always clean the staging folder, even if something failed above.
  fs.rmSync(workRoot, { recursive: true, force: true });
}
