import assert from "node:assert/strict";
import fs from "fs/promises";
import Module from "node:module";
import os from "os";
import path from "path";
import { test, type TestContext } from "node:test";

const electronPath = require.resolve("electron");
const originalElectron = require.cache[electronPath];
let selectedExtensions: string[][] = [];
let userData: string;
const electron = new Module(electronPath, module);
electron.exports = {
  app: { getAppPath: () => path.resolve(__dirname, "../.."), getPath: () => userData },
  dialog: {
    showOpenDialog: async (options: { filters: { extensions: string[] }[] }) => {
      selectedExtensions = options.filters.map(filter => filter.extensions);
      return { canceled: true, filePaths: [] };
    },
  },
};

require.cache[electronPath] = electron;
let importPs2CdGame: typeof import("./cd-import.service").importPs2CdGame;
let openAskGameFiles: typeof import("./library.service").openAskGameFiles;
try {
  ({ importPs2CdGame } = require("./cd-import.service"));
  ({ openAskGameFiles } = require("./library.service"));
} finally {
  if (originalElectron) require.cache[electronPath] = originalElectron;
  else delete require.cache[electronPath];
}

async function testLibrary(t: TestContext, gameId: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-ps2-cd-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  userData = root;
  const library = path.join(root, "library");
  const cfg = path.join(library, "CFG");
  await fs.mkdir(cfg, { recursive: true });
  await fs.writeFile(
    path.join(cfg, gameId + ".cfg"),
    "Release=2001\nDeveloper=Test\nDescription=Test disc\nPlayers=1\n",
  );
  return { root, library };
}

test("the PS2 CD picker offers ISO and CUE together", async () => {
  await openAskGameFiles(true, false);
  assert.deepEqual(selectedExtensions, [["iso", "cue"]]);
  await openAskGameFiles(true, false, true);
  assert.deepEqual(selectedExtensions, [["cue", "bin", "zip", "vcd"]]);
  await openAskGameFiles(false, true);
  assert.deepEqual(selectedExtensions, [["iso", "zso"]]);
});

test("PS2 CD import detects an ISO and copies the bytes into CD without replacing an existing game", async t => {
  const gameId = "SLUS_999.99";
  const { root, library } = await testLibrary(t, gameId);
  const sourcePath = path.join(root, "Test disc.ISO");
  const original = Buffer.alloc(32 * 2048, 0x4c);
  original.write("\x01CD001\x01", 16 * 2048, "binary");
  original.write("BOOT2 = cdrom0:\\" + gameId + ";1\r\n", 20 * 2048, "ascii");
  await fs.writeFile(sourcePath, original);

  const stages: string[] = [];
  const imported = await importPs2CdGame(sourcePath, library, undefined, undefined, false, (_, stage) => stages.push(stage));
  const destination = path.join(library, "CD", "Test disc.iso");
  assert.equal(imported.success, true, imported.message);
  assert.equal(imported.gameId, gameId);
  assert.equal(imported.isoPath, destination);
  assert.deepEqual(await fs.readFile(sourcePath), original);
  assert.deepEqual(await fs.readFile(destination), original);
  assert.ok(stages.includes("Copying ISO to CD"));

  const retry = await importPs2CdGame(sourcePath, library, gameId, "Test disc", false);
  assert.equal(retry.success, false);
  assert.match(retry.message ?? "", /already exists/i);
  assert.deepEqual(await fs.readFile(destination), original);
});

test("PS2 CD import still converts a raw BIN referenced by a CUE", async t => {
  const gameId = "SLUS_999.98";
  const { root, library } = await testLibrary(t, gameId);
  const sourcePath = path.join(root, "Raw disc.cue");
  const data = Buffer.alloc(2048, 0x4c);
  const sector = Buffer.alloc(2352, 0x7d);
  data.copy(sector, 16);
  await fs.writeFile(path.join(root, "Raw disc.bin"), sector);
  await fs.writeFile(sourcePath, 'FILE "Raw disc.bin" BINARY\n  TRACK 01 MODE1/2352\n    INDEX 01 00:00:00\n');

  const imported = await importPs2CdGame(sourcePath, library, gameId, "Raw disc", false);
  const destination = path.join(library, "CD", "Raw disc.iso");
  assert.equal(imported.success, true, imported.message);
  assert.equal(imported.isoPath, destination);
  assert.deepEqual(await fs.readFile(destination), data);
  assert.deepEqual(await fs.readFile(path.join(root, "Raw disc.bin")), sector);
  const retry = await importPs2CdGame(sourcePath, library, "SLES_999.98", "Raw disc", false);
  assert.equal(retry.success, false);
  assert.match(retry.message ?? "", /already exists/i);
  assert.deepEqual(await fs.readFile(destination), data);
});
