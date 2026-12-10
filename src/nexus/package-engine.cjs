// SPDX-License-Identifier: MIT
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, createPublicKey, verify} = require('node:crypto');

const envelopeName = 'nexus-engine.json';
function digest(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value); }
function relativeName(value) {
  return typeof value === 'string' && value.length <= 200 && value.split('/').every(part =>
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) && !part.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
async function regularFile(folder, name, bytes) {
  if (!relativeName(name)) throw new Error('Invalid engine package path.');
  let current = folder;
  for (const part of name.split('/')) {
    current = path.join(current, part);
    const item = await fs.lstat(current);
    if (item.isSymbolicLink() || (await fs.realpath(current)).toLowerCase() !== current.toLowerCase())
      throw new Error('Engine packages cannot contain links.');
  }
  const item = await fs.lstat(current);
  if (!item.isFile() || (bytes !== undefined && item.size !== bytes)) throw new Error('Engine package file size differs: ' + name);
  return current;
}
async function verifyReleaseSignature(raw, signature, resources) {
  const xml = await fs.readFile(path.join(resources, 'nexus-release-public.xml'), 'utf8');
  const modulus = /<Modulus>([^<]+)<\/Modulus>/.exec(xml)?.[1];
  const exponent = /<Exponent>([^<]+)<\/Exponent>/.exec(xml)?.[1];
  if (!modulus || !exponent) throw new Error('Invalid Orbit engine trust key.');
  const key = createPublicKey({format: 'jwk', key: {kty: 'RSA',
    n: Buffer.from(modulus, 'base64').toString('base64url'), e: Buffer.from(exponent, 'base64').toString('base64url')}});
  return verify('RSA-SHA256', raw, key, signature);
}
async function readEnginePackage(image, resources) {
  const folder = await fs.realpath(path.dirname(image));
  const envelope = path.join(folder, envelopeName);
  try { await fs.lstat(envelope); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const stat = await fs.lstat(await regularFile(folder, envelopeName));
  if (stat.size > 65536) throw new Error('Engine envelope is too large.');
  const raw = await fs.readFile(envelope);
  const signature = await fs.readFile(await regularFile(folder, 'nexus-engine.sig', 384));
  if (!(await verifyReleaseSignature(raw, signature, resources))) throw new Error('Nexus engine signature verification failed.');
  const doc = JSON.parse(raw.toString('utf8'));
  if (doc.format !== 'nexus-engine-package' || doc.version !== 1 || doc.engine?.interface !== 1 ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(doc.engine?.version || '') ||
      doc.engine.platform !== process.platform || doc.engine.arch !== process.arch ||
      typeof doc.release !== 'string' || !doc.release.length || doc.release.length > 120 ||
      typeof doc.profile !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(doc.profile) ||
      doc.modes?.fresh !== true || doc.modes?.update !== true ||
      !Array.isArray(doc.files) || !doc.files.length || doc.files.length > 128 ||
      !relativeName(doc.engine.entry) || !doc.engine.entry.startsWith('engine/') || !doc.engine.entry.endsWith('.ps1')) {
    throw new Error('Unsupported Nexus engine envelope, platform or interface.');
  }
  const languagePack = doc.options?.languagePack === 1;
  const languages = doc.options?.languages;
  if (languages !== undefined && (!Array.isArray(languages) || !languages.length || languages.length > 32 ||
      languages.some(item => !/^[a-z]{3}$/.test(item?.code || '') || typeof item.label !== 'string' || !item.label.length || item.label.length > 80) ||
      new Set(languages.map(item => item.code)).size !== languages.length)) throw new Error('Invalid package language choices.');
  const files = new Map();
  for (const file of doc.files) {
    if (!relativeName(file?.name) || files.has(file.name.toLowerCase()) ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !digest(file.sha256) ||
        ['nexus-engine.json', 'nexus-engine.sig'].includes(file.name.toLowerCase())) throw new Error('Invalid engine file declaration.');
    files.set(file.name.toLowerCase(), file);
    await regularFile(folder, file.name, file.bytes);
  }
  const declared = name => files.get(name?.toLowerCase());
  if (!declared(doc.engine.entry) || doc.packageManifest !== 'nexus-package.json' || !declared(doc.packageManifest) ||
      !declared('nexus-package.sig') || !declared(doc.system?.name) || !doc.system.name.endsWith('.img') ||
      doc.system.name.includes('/') || path.basename(image) !== doc.system.name ||
      !declared(doc.fresh?.name) || doc.fresh.name.includes('/') ||
      !Number.isSafeInteger(doc.fresh.diskBytes) || !Number.isSafeInteger(doc.reservationBytes) ||
      declared(doc.system.name).bytes <= 0 || doc.reservationBytes < declared(doc.system.name).bytes ||
      doc.fresh.diskBytes <= doc.reservationBytes) throw new Error('Incomplete engine package or disk layout.');
  return {release: doc.release, profile: doc.profile, languages, languagePack,
    system: {...declared(doc.system.name), file: path.join(folder, doc.system.name)},
    fresh: {...declared(doc.fresh.name), diskBytes: doc.fresh.diskBytes, file: path.join(folder, doc.fresh.name)},
    reservationBytes: doc.reservationBytes, manifest: envelope,
    manifestSha256: createHash('sha256').update(raw).digest('hex'), compatibility: {fresh: null, update: null},
    engine: {envelope, version: doc.engine.version, packageManifestSha256: declared(doc.packageManifest).sha256},
    engineFiles: doc.files.map(file => ({...file, file: path.join(folder, ...file.name.split('/'))}))};
}
module.exports = {readEnginePackage, verifyReleaseSignature};
