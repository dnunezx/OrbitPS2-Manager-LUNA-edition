import { Game } from '@shared/types/game.type';

/** Existing filename-based art remains visible alongside LUNA's serial art. */
export function ps1StorageIdentity(game: Game): string | undefined {
  if (game.system !== 'PS1' || !game.filename) return undefined;
  return game.filename.replace(/\.[^./\\]+$/, '');
}

export const ps1VcdStorageIdentity = ps1StorageIdentity;

export function ps1ArtworkIdentities(game: Game): string[] {
  if (game.system !== 'PS1') return [];
  return [...new Set([game.gameId, ps1StorageIdentity(game)].filter((id): id is string => !!id))];
}
