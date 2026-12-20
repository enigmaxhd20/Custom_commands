const fs = require('fs');
const path = require('path');
const archiverModule = require('archiver');
const archiver = archiverModule.default || archiverModule;

const regolithRoot = path.resolve(__dirname, '..');
const projectRoot = path.resolve(regolithRoot, '..');
const cwdBP = path.resolve(process.cwd(), 'BP');
const cwdRP = path.resolve(process.cwd(), 'RP');
const projectSP = path.join(projectRoot, 'SP');

const manifest = JSON.parse(
  fs
    .readFileSync(path.join(cwdBP, 'manifest.json'), 'utf8')
    .replace(/^\uFEFF/, ''),
);

const config = JSON.parse(
  fs
    .readFileSync(path.join(regolithRoot, 'config.json'), 'utf8')
    .replace(/^\uFEFF/, ''),
);
const projectWT = config.packs?.worldTemplate
  ? path.resolve(regolithRoot, config.packs.worldTemplate)
  : null;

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

if (typeof config.name !== 'string' || !config.name.trim()) {
  throw new Error(
    'package_mcaddon: config.json must define a non-empty "name"',
  );
}

const packName = sanitizeName(config.name);
const packVersion = Array.isArray(manifest.header.version)
  ? manifest.header.version.join('.')
  : String(manifest.header.version);

const outDir = path.join(regolithRoot, 'build');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${packName}-${packVersion}.mcaddon`);

const output = fs.createWriteStream(outFile);
const archive = archiver('zip', { zlib: { level: 9 } });

output.on('close', () => {
  console.log(
    `package_mcaddon: generated ${outFile} (${archive.pointer()} bytes)`,
  );
});
archive.on('error', (err) => {
  throw err;
});

archive.pipe(output);
archive.directory(cwdBP, 'BP');
archive.directory(cwdRP, 'RP');

if (fs.existsSync(projectSP)) {
  archive.directory(projectSP, 'SP');
  console.log('package_mcaddon: SP included in the package');
} else {
  console.log('package_mcaddon: SP not found, skipped (optional)');
}

if (projectWT && fs.existsSync(projectWT)) {
  archive.directory(projectWT, 'WT');
  console.log('package_mcaddon: WT included in the package');
} else {
  console.log('package_mcaddon: WT not configured or not found, skipped (optional)');
}

archive.finalize(); 
