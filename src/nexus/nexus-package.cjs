// SPDX-License-Identifier: MIT
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const execFile = require('node:util').promisify(require('node:child_process').execFile);

const {readEnginePackage} = require('./package-engine.cjs');
const manifestName = 'nexus-package.json';
const testedDiskBytes = 160041885696;
const systemBytes = 7 * 1024 ** 3;
const metadataBytes = 20578304;
const metadataSha256 = 'ab9139d54a12f7fee41cdf7b87f7e2a9222d7de36cc4396f9c07f3622882bded';

function validName(name, extension) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/.test(name) &&
    name.endsWith(extension) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name);
}

function validDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function validRequirements(required) {
  const movieFiles = ['/bn/modules/movie.so', '/bn/modules/nexus-movie-stock.so', '/bn/nexus/movies/register',
    '/bn/nexus/movies/Motion.psm'];
  const extended = required?.profile === 'third-party-hdd' ? movieFiles.concat(
    '/home/bn/.xsession', '/bn/xwindow/nexus-desktop.qvwmrc', '/bn/xwindow/tools/nexus-startx', '/bn/nexus/emelfm') : movieFiles;
  return ['sony-hdd', 'third-party-hdd'].includes(required?.profile) && Array.isArray(required.components) &&
    (required.components.length === 6 || (required.components.length === 6 + extended.length &&
     extended.every(name => required.components.some(item => item?.path === name)))) && required.components.every(component =>
      typeof component?.path === 'string' && validDigest(component.sha256) &&
      (component.previousSha256 === undefined ||
       (Array.isArray(component.previousSha256) && component.previousSha256.every(validDigest))));
}

async function localFile(folder, name, bytes) {
  const file = path.join(folder, name);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size !== bytes || await fs.realpath(file) !== file) {
    throw new Error(`Expected a regular ${bytes}-byte package file: ${name}`);
  }
  return file;
}

async function verifyHash(file, expected) {
  const handle = await fs.open(file, 'r');
  try {
    const hash = createHash('sha256');
    for await (const block of handle.createReadStream({ autoClose: false, highWaterMark: 1024 ** 2 })) hash.update(block);
    if (hash.digest('hex') !== expected) throw new Error(`SHA-256 mismatch: ${path.basename(file)}`);
  } finally {
    await handle.close();
  }
}

async function readPackage(selectedImage,resources=path.join(process.resourcesPath || path.resolve(__dirname,'../../..','resources'),'nexus-installer')) {
  if (typeof selectedImage !== 'string' || !path.isAbsolute(selectedImage) || selectedImage.startsWith('\\\\')) {
    throw new Error('Select a Nexus image on a local drive.');
  }
  const folder = await fs.realpath(path.dirname(selectedImage));
  if (folder.startsWith('\\\\')) throw new Error('Select a Nexus image on a local drive.');
  const enginePackage = await readEnginePackage(selectedImage, resources);
  if (enginePackage) return enginePackage;
  const manifest = path.join(folder, manifestName);
  const stat = await fs.lstat(manifest).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('The selected image needs nexus-package.json beside it.');
    throw error;
  });
  if (!stat.isFile() || stat.size > 64 * 1024 || await fs.realpath(manifest) !== manifest) {
    throw new Error('Expected a local nexus-package.json beside the selected image.');
  }
  const raw = await fs.readFile(manifest);
  const doc = JSON.parse(raw.toString('utf8'));
  if (doc?.format === 'nexus-hdd-package' && Number.isInteger(doc.version) && doc.version > 3)
    throw new Error('A newer Nexus Manager is required for this package format.');
  if (doc?.format !== 'nexus-hdd-package' || ![1, 2, 3].includes(doc.version) ||
      (doc.version === 2 && !validRequirements(doc.required)) || (doc.version === 1 && doc.required !== undefined) ||
      typeof doc.release !== 'string' || !(doc.version === 3 ? /^[A-Za-z0-9][A-Za-z0-9._ \u2022-]{0,79}$/ :
        /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/).test(doc.release) ||
      !validName(doc.system?.name, '.img') || !validDigest(doc.system.sha256) ||
      !validDigest(doc.system.bodySha256) || doc.system.bytes !== systemBytes ||
      !validName(doc.fresh?.name, '.bin') || doc.fresh.bytes !== metadataBytes ||
      doc.fresh.diskBytes !== testedDiskBytes || doc.fresh.sha256 !== metadataSha256) {
    throw new Error('This Nexus package format or drive profile is unsupported.');
  }
  if (path.basename(selectedImage) !== doc.system.name) {
    throw new Error(`Select ${doc.system.name}, the system image named in the package manifest.`);
  }
  const system = { ...doc.system, file: await localFile(folder, doc.system.name, systemBytes) };
  const fresh = { ...doc.fresh, file: await localFile(folder, doc.fresh.name, metadataBytes) };
  const manifestSha256 = createHash('sha256').update(raw).digest('hex');
  let compatibility;
  if (doc.version === 3) {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await execFile(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(resources, 'Test-NexusRelease.ps1'), '-ManifestPath', manifest, '-ExpectedSha256', manifestSha256],
      { windowsHide: true });
    compatibility = JSON.parse(stdout.trim());
    if (compatibility.fresh && compatibility.update) throw new Error([...(new Set(Object.values(compatibility)))].join(' '));
  }
  return { release: doc.release, system, fresh, manifest, manifestSha256, compatibility, languages: undefined, languagePack: false };
}

async function verifyPackage(selectedImage,resources) {
  const pkg = await readPackage(selectedImage,resources);
  if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    if (pkg.engineFiles) {
    for (const file of pkg.engineFiles) await verifyHash(file.file, file.sha256);
  } else {
    await Promise.all([verifyHash(pkg.system.file, pkg.system.sha256), verifyHash(pkg.fresh.file, pkg.fresh.sha256)]);
  }
  }
  }
  }
  }
  }
  }
  }
  return pkg;
}

module.exports = { readPackage, verifyPackage };
