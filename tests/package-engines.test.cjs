// Development harness. All writes use Nexus ordinary-file models.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, generateKeyPairSync, sign, randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');

async function main() {
  const orbit = process.argv[2];
  const nexus = path.resolve(process.argv[3]);
  const resources = path.join(orbit, 'resources/nexus-installer');
  const {readPackage, verifyPackage} = require(path.join(process.env.ORBIT_ENGINE_COMPILED === '1' ? path.join(orbit, 'dist') : orbit, 'src/nexus/nexus-package.cjs'));
  const {NexusJobs} = require(path.join(process.env.ORBIT_ENGINE_COMPILED === '1' ? path.join(orbit, 'dist') : orbit, 'src/nexus/nexus-jobs.cjs'));
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const run = path.join(orbit, 'build/package-engine-checks', randomUUID());
  await fs.mkdir(run, {recursive: true});
  const trust = path.join(run, 'bootstrap');
  await fs.cp(resources, trust, {recursive: true});
  const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 3072});
  const jwk = publicKey.export({format: 'jwk'});
  const xml = `<RSAKeyValue><Modulus>${Buffer.from(jwk.n,'base64url').toString('base64')}</Modulus><Exponent>${Buffer.from(jwk.e,'base64url').toString('base64')}</Exponent></RSAKeyValue>`;
  await fs.writeFile(path.join(trust, 'nexus-release-public.xml'), xml);
  const sha = data => createHash('sha256').update(data).digest('hex');
  async function signed(file, doc) {
    const raw = Buffer.from(JSON.stringify(doc, null, 2) + '\n');
    await fs.writeFile(file, raw);
    await fs.writeFile(file.replace(/\.json$/, '.sig'), sign('RSA-SHA256', raw, privateKey));
  }
  async function fixture(profile, version) {
    const original = path.join(nexus, 'build/runtime-update-v01', profile, 'rc8');
    const manifest = JSON.parse(await fs.readFile(path.join(original, 'nexus-package.json')));
    const folder = path.join(run, profile + '-engine-' + version);
    const engine = path.join(folder, 'engine');
    await fs.mkdir(engine, {recursive: true});
    await fs.link(path.join(original, manifest.system.name), path.join(folder, manifest.system.name));
    await fs.copyFile(path.join(original, manifest.fresh.name), path.join(folder, manifest.fresh.name));
    manifest.operations = {fresh: ['hybrid-fresh-v1'], update: ['ext2-files-v1']};
    manifest.required.components = manifest.required.components.filter(item => item.path === '/bn/nexus/programs/hardware-profile');
    delete manifest.required.nativeRuntimes;
    manifest.retireFixture = version === 2;
    await signed(path.join(folder, 'nexus-package.json'), manifest);
    await fs.cp(resources, engine, {recursive: true});
    await fs.writeFile(path.join(engine, 'nexus-release-public.xml'), xml);
    const names = ['NexusUpdateModel.cs', 'BlankHddModel.cs', 'Run-FileEngine.ps1'];
    if (version === 2) names.push('GuardedRetirement.cs');
    for (const name of names) await fs.copyFile(path.join(orbit, 'tests/fixtures', name), path.join(engine, name));
    const files = [];
    for (const name of [...(await fs.readdir(engine)).map(name => 'engine/' + name), 'nexus-package.json', 'nexus-package.sig', manifest.fresh.name]) {
      const data = await fs.readFile(path.join(folder, name));
      files.push({name, bytes: data.length, sha256: sha(data)});
    }
    files.push({name: manifest.system.name, bytes: manifest.system.bytes, sha256: manifest.system.sha256});
    const envelope = {format: 'nexus-engine-package', version: 1, release: manifest.release, profile: manifest.required.profile,
      modes: {fresh: true, update: true}, system: {name: manifest.system.name},
      fresh: {name: manifest.fresh.name, diskBytes: manifest.fresh.diskBytes}, reservationBytes: 8623489024,
      packageManifest: 'nexus-package.json', engine: {interface: 1, version: String(version), platform: 'win32', arch: 'x64', entry: 'engine/Run-FileEngine.ps1'}, files};
    await signed(path.join(folder, 'nexus-engine.json'), envelope);
    return {folder, envelope, manifest, image: path.join(folder, manifest.system.name)};
  }
  const fingerprint = async () => {
    const names = ['src/nexus/package-engine.cjs', 'src/nexus/nexus-package.cjs', 'src/nexus/nexus-jobs.cjs',
      'resources/nexus-installer/Nexus-EngineEnvelope.ps1', 'resources/nexus-installer/Invoke-Nexus-PackageJob.ps1'];
    return Promise.all(names.map(async name => [name, sha(await fs.readFile(path.join(orbit,name)))]));
  };
  const frozen = await fingerprint();
  const target = {Number: 900, Model: 'Ordinary-file test model', Serial: 'FILE-MODEL', UniqueId: 'FILE-MODEL',
    Path: 'file-model', Size: 160041885696, FreshEligible: true, UpdateEligible: true, kind: 'file-model'};
  async function operation(pkg, mode) {
    const jobs = new NexusJobs({resources: trust, profile: run, powershell,
      execFile: (exe, args, options, callback) => {
        if (args.includes(path.join(trust, 'Get-Nexus-Targets.ps1'))) return callback(null, JSON.stringify([target]));
        const at = args.indexOf('-RequestPath');
        const hashAt = args.indexOf('-RequestSha256');
        execFile(powershell, ['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(trust,'Invoke-Nexus-PackageJob.ps1'),
          '-RequestPath',args[at+1],'-RequestSha256',args[hashAt+1],'-FileBackedTest'], options, callback);
      }});
    const [disk] = await jobs.list();
    return jobs.start(pkg, disk.token, mode, mode === 'fresh' ? 'FORMAT FILE-MODEL' : '', () => {});
  }
  const results = [];
  for (const [profile, version] of [['third-party',1], ['third-party',2], ['sony',2]]) {
    const item = await fixture(profile, version);
    const pkg = await verifyPackage(item.image, trust);
    for (const mode of process.env.ORBIT_ENGINE_QUICK === '1' ? ['update'] : ['update','fresh']) {
      console.log(`Checking ${profile} engine ${version} ${mode}`);
      const result = await operation(pkg, mode);
      assert.equal(result.ok, true, JSON.stringify(result));
      const evidence = JSON.parse(await fs.readFile(result.receipt));
      assert.equal(evidence.physical_access, false);
      if (mode === 'update') assert.equal(evidence.retired, version === 2);
      results.push({profile, version, mode, ...evidence});
      console.log(`Passed ${profile} engine ${version} ${mode}`);
    }
    if (profile === 'third-party' && version === 1) {
      // An engine v1 package cannot perform the new v2 operation.
      item.manifest.retireFixture = true;
      await signed(path.join(item.folder, 'nexus-package.json'), item.manifest);
      for (const name of ['nexus-package.json','nexus-package.sig']) {
        const data = await fs.readFile(path.join(item.folder,name));
        Object.assign(item.envelope.files.find(row => row.name === name), {bytes: data.length, sha256: sha(data)});
      }
      await signed(path.join(item.folder,'nexus-engine.json'),item.envelope);
      const unavailable = await operation(await readPackage(item.image,trust),'update');
      assert.equal(unavailable.ok,false);
      assert.match(unavailable.error,/does not support guarded retirement/);
      results.push({engine1_refuses_new_operation: true});
    }
    const envelopePath = path.join(item.folder,'nexus-engine.json');
    const signedRaw = await fs.readFile(envelopePath);
    await fs.writeFile(envelopePath, Buffer.concat([signedRaw,Buffer.from(' ')]));
    await assert.rejects(readPackage(item.image,trust),/signature/);
    await fs.writeFile(envelopePath,signedRaw);
    item.envelope.engine.interface = 2;
    await signed(envelopePath,item.envelope);
    await assert.rejects(readPackage(item.image,trust),/interface/);
    item.envelope.engine.interface = 1;
    item.envelope.files.push({...item.envelope.files[0],name:item.envelope.files[0].name.toUpperCase()});
    await signed(envelopePath,item.envelope);
    await assert.rejects(readPackage(item.image,trust),/declaration/);
    item.envelope.files.pop();
    await signed(envelopePath,item.envelope);
    const selected = await readPackage(item.image,trust);
    await fs.appendFile(path.join(item.folder,'engine/Run-FileEngine.ps1'),'\n# changed after selection\n');
    const tampered = await operation(selected,'update');
    assert.equal(tampered.ok,false);
    assert.match(tampered.error,/file size|checksum/);
  }
  // Legacy signed packages still reach the existing reader and compatibility check.
  for (const profile of ['sony','third-party']) {
    const directory = path.join(nexus,'build/runtime-update-v01',profile,'rc8');
    const doc = JSON.parse(await fs.readFile(path.join(directory,'nexus-package.json')));
    const old = await readPackage(path.join(directory,doc.system.name),resources);
    assert.equal(old.compatibility.update,null);
    assert.equal(old.engine,undefined);
  }
  assert.deepEqual(await fingerprint(),frozen);
  await fs.writeFile(path.join(orbit,'build/package-engine-acceptance.json'),JSON.stringify({run,frozen,results,physical_access:false},null,2)+'\n');
  console.log('Frozen Orbit dispatcher passed both engine versions, both modes, both profiles and refusal checks.');
}
main().catch(error => {console.error(error);process.exitCode=1;});
