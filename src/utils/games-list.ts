import * as fs from "fs/promises";
import path from "path";
import { createLogger } from "../logger";
import { getAssetsDir } from "./resource-path";
import { isKnownPs1Conflict } from "./ps1-disc-identity";

const log = createLogger("games-list");

const PS1_GAMES_LIST_CANDIDATE_PATHS = [
  path.join(getAssetsDir(), "ps1-gameslist.txt"),
  path.resolve(__dirname, "../assets/ps1-gameslist.txt"),
  path.resolve(__dirname, "../../assets/ps1-gameslist.txt"),
  path.resolve(process.cwd(), "assets/ps1-gameslist.txt"),
];

interface Ps1GamesList {
  names: Map<string, string>;
  ambiguousIds: Set<string>;
}

let ps1GamesList: Promise<Ps1GamesList | null> | undefined;

function loadPs1GamesList() {
  return (ps1GamesList ??= readPs1GamesList());
}

async function readPs1GamesList(): Promise<Ps1GamesList | null> {

  for (const candidate of PS1_GAMES_LIST_CANDIDATE_PATHS) {
    try {
      const content = await fs.readFile(candidate, "utf-8");
      const map = new Map<string, string>();
      const ambiguous = new Set<string>();

      content.split(/\r?\n/).forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }

        const [id, ...nameParts] = trimmed.split(/\s+/);
        if (!id || nameParts.length === 0) {
          return;
        }

        const key = id.toUpperCase();
        const name = nameParts.join(" ");
        const existing = map.get(key);
        if (existing && existing !== name) {
          ambiguous.add(key);
          return;
        }
        map.set(key, name);
      });

      if (map.size > 0) {
        log.verbose(
          `Loaded PS1 games list (${map.size} serials, ${ambiguous.size} ambiguous) from ${candidate}`
        );
        return { names: map, ambiguousIds: ambiguous };
      }
    } catch (err) {
      log.verbose(`PS1 games list not at ${candidate}, trying next candidate`);
    }
  }

  log.warn("PS1 games list not found in any candidate path — titles will fall back to filenames");
  return null;
}

export async function findPs1GameName(gameId: string) {
  const list = await loadPs1GamesList();
  if (!list) {
    return undefined;
  }

  const key = gameId.toUpperCase();
  if (list.ambiguousIds.has(key) || isKnownPs1Conflict(gameId)) {
    log.warn(
      `PS1 serial ${key} maps to multiple titles; refusing canonical title selection`
    );
    return undefined;
  }
  return list.names.get(key);
}

export async function isPs1GameIdAmbiguous(gameId: string): Promise<boolean> {
  const list = await loadPs1GamesList();
  const key = gameId.toUpperCase();
  return (list?.ambiguousIds.has(key) ?? false) || isKnownPs1Conflict(gameId);
}

const PS2_GAMES_LIST_CANDIDATE_PATHS = [
  path.join(getAssetsDir(), "ps2-gameslist.txt"),
  path.resolve(__dirname, "../assets/ps2-gameslist.txt"),
  path.resolve(__dirname, "../../assets/ps2-gameslist.txt"),
  path.resolve(process.cwd(), "assets/ps2-gameslist.txt"),
];

let cachedPs2GamesList: Map<string, string> | null = null;
let attemptedToLoadPs2GamesList = false;

async function loadPs2GamesList() {
  if (attemptedToLoadPs2GamesList) {
    return cachedPs2GamesList;
  }

  attemptedToLoadPs2GamesList = true;

  for (const candidate of PS2_GAMES_LIST_CANDIDATE_PATHS) {
    try {
      const content = await fs.readFile(candidate, "utf-8");
      const map = new Map<string, string>();

      content.split(/\r?\n/).forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }

        const [id, ...nameParts] = trimmed.split(/\s+/);
        if (!id || nameParts.length === 0) {
          return;
        }

        map.set(id.toUpperCase(), nameParts.join(" "));
      });

      if (map.size > 0) {
        cachedPs2GamesList = map;
        log.verbose(`Loaded PS2 games list (${map.size} titles) from ${candidate}`);
        return cachedPs2GamesList;
      }
    } catch (err) {
      log.verbose(`PS2 games list not at ${candidate}, trying next candidate`);
    }
  }

  cachedPs2GamesList = null;
  log.warn("PS2 games list not found in any candidate path — titles will fall back to filenames");
  return cachedPs2GamesList;
}

export async function findPs2GameName(gameId: string) {
  const list = await loadPs2GamesList();
  if (!list) {
    return undefined;
  }

  return list.get(gameId.toUpperCase());
}
