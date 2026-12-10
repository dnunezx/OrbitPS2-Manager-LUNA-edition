// SPDX-License-Identifier: MIT
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

const reservationBytes = 8 * 1024 ** 3 + 32 * 1024 ** 2;
function layout(pkg) {
  const reserved = pkg.reservationBytes ?? reservationBytes;
  return { systemBytes: pkg.system.bytes, reservationBytes: reserved, gamesBytes: pkg.fresh.diskBytes - reserved };
}
class NexusJobs {
  constructor({ resources, profile, powershell, execFile, io = fs, intervalMs = 250 }) {
    Object.assign(this, { resources, profile, powershell, execFile, io, intervalMs });
    this.targets = new Map(); this.logs = new Map();
  }
  exec(script, args) {
    return new Promise((resolve, reject) => this.execFile(this.powershell,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.resources, script), ...args],
      { windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout || '')));
  }
  async list(pkg) {
    const raw = await this.exec('Get-Nexus-Targets.ps1', pkg?.engine ? ['-PackageEngine'] : []);
    const data = JSON.parse(raw.replace(/^\uFEFF/, '').trim());
    if (!Array.isArray(data)) throw new Error('The drive inventory returned an invalid result.');
    this.targets.clear();
    return data.map(disk => {
      const token = randomUUID();
      this.targets.set(token, JSON.parse(JSON.stringify(disk)));
      return { token, number: disk.Number, model: disk.Model, serial: disk.Serial, bytes: disk.Size,
        layout: disk.PartitionStyle, partitions: disk.Partitions, offline: disk.IsOffline,
        logicalSectorBytes: disk.LogicalSectorSize, physicalSectorBytes: disk.PhysicalSectorSize,
        updateEligible: disk.UpdateEligible, freshEligible: disk.FreshEligible,
        updateReasons: disk.UpdateReasons, freshReasons: disk.FreshReasons, storage: disk.Storage };
    });
  }
  async start(pkg, token, mode, confirmation, notify, language, languagePack) {
    const disk = this.targets.get(token);
    if (!disk) throw new Error('Refresh drives and select your HDD again.');
    if (!['update', 'fresh'].includes(mode)) throw new Error('Choose update or fresh install.');
    if (pkg.compatibility?.[mode]) throw new Error(pkg.compatibility[mode]);
    if (!(mode === 'fresh' ? disk.FreshEligible : disk.UpdateEligible)) throw new Error('This drive cannot use the selected operation.');
    if (mode === 'fresh' && (typeof confirmation !== 'string' || confirmation.trim().toUpperCase() !== `FORMAT ${disk.Serial}`.toUpperCase())) {
      throw new Error(`Type FORMAT ${disk.Serial} to erase this drive.`);
    }
    if (pkg.languages?.length && !pkg.languages.some(item => item.code === language)) throw new Error('Choose a dashboard language from this package.');
    if (!pkg.languages?.length && language !== undefined) throw new Error('This package does not supply language choices.');
    if (languagePack && !pkg.languagePack) throw new Error('This image does not support separate language packs.');
    const id = randomUUID(), folder = path.join(this.profile, 'nexus-jobs', id);
    await this.io.mkdir(folder, { recursive: true });
    const requestPath = path.join(folder, 'request.json');
    const request = JSON.stringify({ version: 1, id, mode, imagePath: pkg.system.file,
      manifestSha256: pkg.engine?.packageManifestSha256 ?? pkg.manifestSha256,
      ...(pkg.engine ? {engineEnvelope: pkg.engine.envelope, engineEnvelopeSha256: pkg.manifestSha256} : {}),
      ...(language ? {language} : {}), ...(languagePack ? {languagePack} : {}), target: disk, confirmation: mode === 'fresh' ? confirmation.trim() : '' });
    await this.io.writeFile(requestPath, request, { flag: 'wx' });
    const digest = createHash('sha256').update(request).digest('hex');
    const log = path.join(folder, 'operation.log'); this.logs.set(id, log);
    await this.io.writeFile(log, 'Nexus ' + mode + ' operation. Waiting for Windows administrator access.\n', { flag: 'wx' });
    const emit = value => { try { notify({ ...value, jobId: id }); } catch {} };
    emit({ phase: 'authorizing', message: 'Waiting for Windows administrator access…', percent: null });
    let reading = false, stopped = false, last = '';
    const poll = async () => {
      if (reading || stopped) return; reading = true;
      try {
        const text = await this.io.readFile(path.join(folder, 'progress.json'), 'utf8');
        if (!stopped && text !== last) {
          const update = JSON.parse(text.replace(/^\uFEFF/, ''));
          if (update.id === id && typeof update.phase === 'string') {
            emit({ phase: update.phase, message: String(update.message || ''),
              percent: Number.isFinite(update.percent) ? Math.max(0, Math.min(99, update.percent)) : null,
              done: update.done, total: update.total, unit: update.unit }); last = text;
          }
        }
      } catch {} finally { reading = false; }
    };
    const timer = setInterval(poll, this.intervalMs);
    let launchError;
    try {
      try { await this.exec('Open-Nexus-Gui-Job.ps1', ['-RequestPath', requestPath, '-RequestSha256', digest]); }
      catch (error) { launchError = error; }
      await poll();
      let result;
      try { result = JSON.parse((await this.io.readFile(path.join(folder, 'result.json'), 'utf8')).replace(/^\uFEFF/, '')); }
      catch {
        const error = launchError ? String(launchError.message || launchError) : 'The disk helper closed before reporting a verified result.';
        await this.io.appendFile(log, error + '\n');
        result = { id, ok: false, error: /1223|cancel/i.test(error) ? 'Windows administrator access was canceled.' : 'The disk helper stopped before reporting a verified result. Open the operation log for details.' };
      }
      if (result.id !== id) throw new Error('The operation receipt belongs to another job.');
      const finished = { ...result, jobId: id, log, phase: result.ok ? 'complete' : 'failed',
        percent: result.ok ? 100 : null, message: result.ok ? result.message : result.error };
      stopped = true; clearInterval(timer);
      emit(finished); return finished;
    } finally { stopped = true; clearInterval(timer); }
  }
  log(id) { const file = this.logs.get(id); if (!file) throw new Error('This operation log is unavailable.'); return file; }
}
module.exports = { NexusJobs, layout };
