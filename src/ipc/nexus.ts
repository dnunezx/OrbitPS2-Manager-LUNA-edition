// SPDX-License-Identifier: GPL-3.0-only
import { execFile } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import { layout, NexusJobs } from "../nexus/nexus-jobs.cjs";
import { readPackage, verifyPackage } from "../nexus/nexus-package.cjs";
import { readLanguagePack } from "../nexus/language-pack.cjs";

const languageSelectionEnabled = false;

export function registerNexusIpc() {
  const renderer = pathToFileURL(path.resolve(__dirname, "../../angular/browser/index.html"));
  const serve = !app.isPackaged && process.argv.includes("--serve");
  const resources = app.isPackaged
    ? path.join(process.resourcesPath, "nexus-installer")
    : path.resolve(__dirname, "../../../resources/nexus-installer");
  const jobs = new NexusJobs({
    resources,
    profile: app.getPath("userData"),
    powershell: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
    execFile,
  });
  const selections = new WeakMap<Electron.WebContents, { image: string; manifestSha256: string; languagePack?: Awaited<ReturnType<typeof readLanguagePack>> }>();
  let busy = false;
  let diskJob = false;

  function requireWindow(event: IpcMainInvokeEvent) {
    const win = BrowserWindow.fromWebContents(event.sender);
    const frame = event.senderFrame;
    if (!win || !frame || frame.parent !== null) throw new Error("Open Nexus Manager in the app window.");
    const current = new URL(frame.url);
    current.hash = "";
    if (current.href !== renderer.href && !(serve && current.origin === "http://localhost:4200")) {
      throw new Error("Open Nexus Manager in the app window.");
    }
    return win;
  }

  async function currentPackage(sender: Electron.WebContents) {
    const selection = selections.get(sender);
    if (!selection) throw new Error("Choose and verify a Nexus image first.");
    const pkg = await readPackage(selection.image, resources);
    if (pkg.manifestSha256 !== selection.manifestSha256) throw new Error("The manifest changed. Choose the image again.");
    return pkg;
  }

  async function runExclusive<T>(run: () => Promise<T>) {
    if (busy) throw new Error("A Nexus operation is already running.");
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  }

  ipcMain.handle("nexus-manager:choose-image", (event) => {
    const win = requireWindow(event);
    return runExclusive(async () => {
      selections.delete(event.sender);
      const choice = await dialog.showOpenDialog(win, {
        title: "Choose a Nexus system image",
        properties: ["openFile"],
        filters: [{ name: "Nexus system image", extensions: ["img"] }],
      });
      if (choice.canceled) return null;
      const pkg = await verifyPackage(choice.filePaths[0], resources);
      selections.set(event.sender, { image: pkg.system.file, manifestSha256: pkg.manifestSha256 });
      return { image: pkg.system.file, release: pkg.release, diskBytes: pkg.fresh.diskBytes, layout: layout(pkg),
        ...(languageSelectionEnabled ? { languages: pkg.languages, languagePack: pkg.languagePack } : {}) };
    });
  });

  if (languageSelectionEnabled) {
    ipcMain.handle("nexus-manager:choose-language-pack", (event) => {
      const win = requireWindow(event);
      return runExclusive(async () => {
        const pkg = await currentPackage(event.sender);
        if (!pkg.languagePack) throw new Error("This image does not support separate language packs.");
        const choice = await dialog.showOpenDialog(win, {
          title: "Add a Nexus language pack",
          properties: ["openFile"],
          filters: [{ name: "Nexus language pack", extensions: ["nexus-lang"] }],
        });
        if (choice.canceled) return null;
        const pack = await readLanguagePack(choice.filePaths[0], pkg, resources);
        selections.get(event.sender)!.languagePack = pack;
        return { name: pack.name };
      });
    });

    ipcMain.handle("nexus-manager:remove-language-pack", (event) => {
      requireWindow(event);
      return runExclusive(async () => {
        const choice = selections.get(event.sender);
        if (choice) delete choice.languagePack;
      });
    });
  }

  ipcMain.handle("nexus-manager:list-drives", (event) => {
    requireWindow(event);
    return runExclusive(async () => {
      const pkg = await currentPackage(event.sender);
      return jobs.list(pkg);
    });
  });

  ipcMain.handle("nexus-manager:start-job", (event, token, mode, confirmation, language) => {
    requireWindow(event);
    return runExclusive(async () => {
      diskJob = true;
      try {
        const pkg = await currentPackage(event.sender);
        // Bundled preview packages need an explicit language. The English base packages use their default.
        const selectedLanguage = languageSelectionEnabled ? language : pkg.languages?.length ? "eng" : undefined;
        const selectedPack = languageSelectionEnabled ? selections.get(event.sender)?.languagePack : undefined;
        return await jobs.start(pkg, token, mode, confirmation, (update: unknown) => {
          if (!event.sender.isDestroyed()) event.sender.send("nexus-manager:job-progress", update);
        }, selectedLanguage, selectedPack);
      } finally {
        diskJob = false;
      }
    });
  });

  ipcMain.handle("nexus-manager:open-log", async (event, id) => {
    requireWindow(event);
    const error = await shell.openPath(jobs.log(id));
    if (error) throw new Error(error);
  });

  return () => diskJob;
}
