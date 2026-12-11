// SPDX-License-Identifier: MIT
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const AdmZip = require('adm-zip');
const { verifyReleaseSignature } = require('./package-engine.cjs');

const maxPackBytes = 32 * 1024 * 1024;

async function readLanguagePack(selected, pkg, resources) {
  if (!path.isAbsolute(selected) || selected.startsWith('\\\\') || path.extname(selected).toLowerCase() !== '.nexus-lang') {
    throw new Error('Choose a local .nexus-lang file.');
  }
  const file = await fs.realpath(selected);
  if ((await fs.lstat(selected)).isSymbolicLink() || file.startsWith('\\\\')) throw new Error('Choose a local language pack file.');
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxPackBytes) throw new Error('Unsupported Nexus language pack size.');
    const raw = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < raw.length) {
      const { bytesRead } = await handle.read(raw, offset, raw.length - offset, offset);
      if (!bytesRead) throw new Error('Language pack changed during inspection.');
      offset += bytesRead;
    }
    const zip = new AdmZip(raw);
    const entries = zip.getEntries();
    if (entries.length !== 6 || new Set(entries.map(entry => entry.entryName)).size !== 6) throw new Error('Invalid Nexus language pack.');
    const manifest = zip.getEntry('language.json');
    const signature = zip.getEntry('language.sig');
    if (!manifest || !signature || manifest.header.method !== 0 || signature.header.method !== 0 ||
        manifest.header.size > 8192 || manifest.header.compressedSize !== manifest.header.size ||
        signature.header.size !== 384 || signature.header.compressedSize !== 384) throw new Error('Invalid language pack signature metadata.');
    const bytes = manifest.getData();
    if (!(await verifyReleaseSignature(bytes, signature.getData(), resources))) throw new Error('Language pack signature verification failed.');
    const doc = JSON.parse(bytes.toString('utf8'));
    if (doc.format !== 'nexus-language-pack' || doc.version !== 1 || typeof doc.label !== 'string' || !doc.label || doc.label.length > 80 ||
        doc.profile !== pkg.profile || doc.baseImageSha256 !== pkg.system.sha256) {
      throw new Error('This language pack does not match the selected Nexus image and adapter.');
    }
    return { name: doc.label, file, sha256: createHash('sha256').update(raw).digest('hex') };
  } finally { await handle.close(); }
}

module.exports = { readLanguagePack };
