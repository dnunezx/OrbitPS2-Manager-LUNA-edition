export const DISC_ICON_SIZE = 128;

export const PSBBN_ART_SIZES = { standard: 256, compact: 128 } as const;
export type PsbbnArtSize = (typeof PSBBN_ART_SIZES)[keyof typeof PSBBN_ART_SIZES];

export type ArtworkSystem = "PS1" | "PS2";

const SHARED_DIMENSIONS = {
  ICO: { width: DISC_ICON_SIZE, height: DISC_ICON_SIZE },
  SCR: { width: 250, height: 188 },
  SCR2: { width: 250, height: 188 },
  BG: { width: 640, height: 480 },
  LGO: { width: 300, height: 125 },
};

export const ARTWORK_DIMENSIONS: Record<ArtworkSystem, Record<string, { width: number; height: number }>> = {
  PS1: {
    ...SHARED_DIMENSIONS,
    COV: { width: 400, height: 400 },
    LAB: { width: 12, height: 200 },
    COV2: { width: 222, height: 200 },
  },
  PS2: {
    ...SHARED_DIMENSIONS,
    COV: { width: 280, height: 400 },
    LAB: { width: 18, height: 240 },
    COV2: { width: 242, height: 344 },
  },
};

export const DEFAULT_ARTWORK_TYPES = {
  PS1: ["COV", "ICO", "SCR", "LGO"],
  PS2: ["COV", "ICO", "SCR", "LGO", "PSBBN"],
};

export const DEFAULT_PS1_IMPORT_ARTWORK_TYPES = {
  popstarter: ["COV"],
  psxcore: ["COV", "LGO", "PSBBN"],
};

/** Artwork path relative to ART. LUNA jackets and shared logos use the disc serial. */
export function artFileForType(type: string, localName: string, saveType = type, gameId = localName): string {
  if (type === "PSBBN") return `PSBBN/${gameId}.png`;
  if (type === "LGO") return `${gameId}_LGO.png`;
  return `${localName}_${saveType}.png`;
}

/** A boolean keeps the existing defaults for callers that do not pick individual assets. */
export type ImportArtwork = boolean | { types: string[]; psbbnSize: PsbbnArtSize };
