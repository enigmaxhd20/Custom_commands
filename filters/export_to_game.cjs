const fs = require('fs');
const path = require('path');
const archiverModule = require('archiver');
const archiver = archiverModule.default || archiverModule;

const cwdBP = path.resolve(process.cwd(), 'BP');
const cwdRP = path.resolve(process.cwd(), 'RP');
const regolithRoot = path.resolve(__dirname, '..');

const projectConfig = JSON.parse(
  fs
    .readFileSync(path.resolve(__dirname, '..', 'config.json'), 'utf8')
    .replace(/^\uFEFF/, ''),
);
const projectRoot = path.resolve(__dirname, '..', '..');
const projectWT = projectConfig.packs?.worldTemplate
  ? path.resolve(regolithRoot, projectConfig.packs.worldTemplate)
  : null;
const projectSP = path.join(projectRoot, 'SP');
const exportWorldTemplateSetting = projectConfig.exportWorldTemplate;

if (
  exportWorldTemplateSetting !== undefined &&
  typeof exportWorldTemplateSetting !== 'boolean'
) {
  throw new Error(
    'export_to_game: "exportWorldTemplate" in config.json must be a boolean',
  );
}

const exportWorldTemplate =
  Boolean(projectWT && fs.existsSync(projectWT)) &&
  exportWorldTemplateSetting !== false;

function sanitizeName(name) {
  return (
    name
      .replace(/§[0-9a-fk-or]/gi, '')
      .trim()
      .replace(/[^a-z0-9_-]+/gi, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '') || 'addon'
  );
}

function readPackManifest(packPath, packName) {
  const manifestPath = path.join(packPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`export_to_game: ${packName} manifest not found at ${manifestPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const uuid = manifest.header?.uuid;
  const rawVersion = manifest.header?.version;
  const version = Array.isArray(rawVersion)
    ? rawVersion
    : typeof rawVersion === 'string'
      ? rawVersion.split('.').map(Number)
      : null;

  if (
    typeof uuid !== 'string' ||
    !Array.isArray(version) ||
    version.length !== 3 ||
    !version.every((part) => Number.isInteger(part) && part >= 0)
  ) {
    throw new Error(
      `export_to_game: invalid UUID or version in ${manifestPath}`,
    );
  }

  return { pack_id: uuid, version };
}

function removeStalePackCopies(packRoot, targetPath, packIds, packName) {
  if (!fs.existsSync(packRoot)) return;

  const resolvedTarget = path.resolve(targetPath).toLowerCase();
  const packIdsToRemove = new Set(packIds.map((packId) => packId.toLowerCase()));
  for (const entry of fs.readdirSync(packRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    const candidatePath = path.join(packRoot, entry.name);
    if (path.resolve(candidatePath).toLowerCase() === resolvedTarget) continue;

    const manifestPath = path.join(candidatePath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (
      typeof manifest.header?.uuid !== 'string' ||
      !packIdsToRemove.has(manifest.header.uuid.toLowerCase())
    ) {
      continue;
    }

    fs.rmSync(candidatePath, { recursive: true, force: true });
    console.log(
      `export_to_game: removed stale ${packName} copy at ${candidatePath}`,
    );
  }
}

function attachWorldPack(worldPath, attachmentFile, packPath, packName) {
  const attachmentPath = path.join(worldPath, attachmentFile);
  const attachments = fs.existsSync(attachmentPath)
    ? JSON.parse(fs.readFileSync(attachmentPath, 'utf8'))
    : [];

  if (!Array.isArray(attachments)) {
    throw new Error(
      `export_to_game: ${attachmentPath} must contain a JSON array`,
    );
  }

  const pack = readPackManifest(packPath, packName);
  const existingIndex = attachments.findIndex(
    (attachment) => attachment.pack_id === pack.pack_id,
  );
  if (existingIndex === -1) {
    attachments.push(pack);
  } else {
    attachments[existingIndex] = {
      ...attachments[existingIndex],
      ...pack,
    };
  }

  fs.writeFileSync(attachmentPath, JSON.stringify(attachments, null, 2));
}

function syncDirectory(sourcePath, targetPath) {
  fs.mkdirSync(targetPath, { recursive: true });

  const sourceEntries = new Set(fs.readdirSync(sourcePath));
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (sourceEntries.has(entry.name)) continue;
    fs.rmSync(path.join(targetPath, entry.name), {
      recursive: true,
      force: true,
    });
  }

  for (const entry of fs.readdirSync(sourcePath, { withFileTypes: true })) {
    const sourceEntryPath = path.join(sourcePath, entry.name);
    const targetEntryPath = path.join(targetPath, entry.name);
    const targetExists = fs.existsSync(targetEntryPath);

    if (entry.isDirectory()) {
      if (targetExists && !fs.statSync(targetEntryPath).isDirectory()) {
        fs.rmSync(targetEntryPath, { force: true });
      }
      syncDirectory(sourceEntryPath, targetEntryPath);
    } else {
      if (targetExists && fs.statSync(targetEntryPath).isDirectory()) {
        fs.rmSync(targetEntryPath, { recursive: true, force: true });
      }
      fs.copyFileSync(sourceEntryPath, targetEntryPath);
    }
  }
}

function exportWorldTemplateTo(root, parentDirectory) {
  const templatePath = path.join(
    root,
    parentDirectory,
    `${projectName}_wt`,
  );
  syncDirectory(projectWT, templatePath);

  const worldBP = path.join(templatePath, 'behavior_packs', 'bp');
  const worldRP = path.join(templatePath, 'resource_packs', 'rp');
  syncDirectory(cwdBP, worldBP);
  syncDirectory(cwdRP, worldRP);
  attachWorldPack(
    templatePath,
    'world_behavior_packs.json',
    worldBP,
    'behavior pack',
  );
  attachWorldPack(
    templatePath,
    'world_resource_packs.json',
    worldRP,
    'resource pack',
  );

  return templatePath;
}

function packageWorldTemplate(templatePath) {
  const manifestPath = path.join(templatePath, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const rawVersion = manifest.header?.version;
  const version = Array.isArray(rawVersion)
    ? rawVersion.join('.')
    : rawVersion;

  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(
      `export_to_game: invalid world-template version in ${manifestPath}`,
    );
  }

  const buildDir = path.join(regolithRoot, 'build');
  fs.mkdirSync(buildDir, { recursive: true });
  const outFile = path.join(
    buildDir,
    `${projectName}-${version}.mctemplate`,
  );
  const output = fs.createWriteStream(outFile);
  const archive = archiver('zip', { zlib: { level: 9 } });

  output.on('close', () => {
    console.log(
      `export_to_game: generated ${outFile} (${archive.pointer()} bytes)`,
    );
  });
  archive.on('error', (error) => {
    throw error;
  });

  archive.pipe(output);
  archive.directory(templatePath, false);
  archive.finalize();
}

if (typeof projectConfig.name !== 'string' || !projectConfig.name.trim()) {
  throw new Error('export_to_game: project name is missing from config.json');
}

const projectName = sanitizeName(projectConfig.name);

const appdata = process.env.APPDATA;
const localAppData = process.env.LOCALAPPDATA;

function getUserRoots(usersPath) {
  if (!fs.existsSync(usersPath)) return [];

  const accountRoots = fs
    .readdirSync(usersPath, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && entry.name.toLowerCase() !== 'shared',
    )
    .map((entry) =>
      path.join(usersPath, entry.name, 'games', 'com.mojang'),
    )
    .filter((root) => fs.existsSync(root));

  const sharedRoot = path.join(usersPath, 'Shared', 'games', 'com.mojang');
  // Signed-in Minecraft profiles ignore Users\Shared, but signed-out profiles use it.
  if (fs.existsSync(sharedRoot)) accountRoots.push(sharedRoot);
  return accountRoots;
}

function discoverMinecraftRoots() {
  const roots = [];

  if (appdata && fs.existsSync(appdata)) {
    const roamingFolders = fs.readdirSync(appdata, { withFileTypes: true });
    for (const folder of roamingFolders) {
      if (!folder.isDirectory() || !/^Minecraft/i.test(folder.name)) {
        continue;
      }

      roots.push(...getUserRoots(path.join(appdata, folder.name, 'Users')));
    }
  }

  if (localAppData) {
    const packagesPath = path.join(localAppData, 'Packages');
    if (fs.existsSync(packagesPath)) {
      const packages = fs.readdirSync(packagesPath, { withFileTypes: true });
      for (const appPackage of packages) {
        if (
          !appPackage.isDirectory() ||
          !/^Microsoft\.Minecraft[^_]*_[^_]+$/i.test(appPackage.name)
        ) {
          continue;
        }

        const root = path.join(
          packagesPath,
          appPackage.name,
          'LocalState',
          'games',
          'com.mojang',
        );
        if (fs.existsSync(root)) roots.push(root);
      }
    }
  }

  return [...new Set(roots.map((root) => path.resolve(root)))];
}

const candidates = discoverMinecraftRoots();

let found = 0;
let templateArchiveCreated = false;

for (const root of candidates) {
  if (!fs.existsSync(root)) continue;
  found++;

  const bpOut = path.join(
    root,
    'development_behavior_packs',
    `${projectName}_bp`,
  );
  const rpOut = path.join(
    root,
    'development_resource_packs',
    `${projectName}_rp`,
  );
  const bpManifest = readPackManifest(cwdBP, 'behavior pack');
  const rpManifest = readPackManifest(cwdRP, 'resource pack');
  removeStalePackCopies(
    path.dirname(bpOut),
    bpOut,
    [bpManifest.pack_id, '6fafa202-6664-41f2-a550-c0b46bd67cfa'],
    'behavior pack',
  );
  removeStalePackCopies(
    path.dirname(rpOut),
    rpOut,
    [rpManifest.pack_id, '438616ca-91a0-4174-adda-92864157d7ef'],
    'resource pack',
  );
  fs.rmSync(bpOut, { recursive: true, force: true });
  fs.rmSync(rpOut, { recursive: true, force: true });
  fs.cpSync(cwdBP, bpOut, { recursive: true });
  fs.cpSync(cwdRP, rpOut, { recursive: true });
  console.log(`export_to_game: copied BP/RP to ${root}`);

  if (fs.existsSync(projectSP)) {
    const spOut = path.join(
      root,
      'development_skin_packs',
      `${projectName}_sp`,
    );
    fs.rmSync(spOut, { recursive: true, force: true });
    fs.cpSync(projectSP, spOut, { recursive: true });
    console.log(
      `export_to_game: copied SP to ${spOut} (confirm in-game that it was recognized)`,
    );
  }

  if (exportWorldTemplate) {
    const developmentTemplate = exportWorldTemplateTo(
      root,
      'development_world_templates',
    );
    const importedTemplate = exportWorldTemplateTo(root, 'world_templates');
    if (!templateArchiveCreated) {
      packageWorldTemplate(importedTemplate);
      templateArchiveCreated = true;
    }
    console.log(
      `export_to_game: copied WT with BP/RP to ${developmentTemplate} and ${importedTemplate}`,
    );
  }
}

if (found === 0) {
  console.error(
    'export_to_game: no Minecraft Bedrock data folders found in APPDATA or LOCALAPPDATA',
  );
  process.exit(1);
}

if (!fs.existsSync(projectSP))
  console.log('export_to_game: SP folder not found, skipped (optional)');
if (!exportWorldTemplate) {
  if (exportWorldTemplateSetting === false && projectWT && fs.existsSync(projectWT)) {
    console.log('export_to_game: WT export disabled by config.json');
  } else {
    console.log('export_to_game: WT folder not found, skipped (optional)');
  }
}
