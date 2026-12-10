import { Game } from '@shared/types/game.type';
import {
  artSaveNameForType,
  KNOWN_ART_TYPES,
} from '@shared/constants/artwork-presets';
import {
  ps1ArtworkIdentities,
  ps1StorageIdentity,
} from '@shared/utils/ps1-artwork-identities';

/** Which section of the library an artwork bulk run should target. */
export type ArtScope = 'PS2' | 'PS1' | 'APPS' | 'ALL';

/** Every asset type available in the artwork database. */
export type ArtType = (typeof KNOWN_ART_TYPES)[number];

/** The asset types preselected by default. */
export const DEFAULT_ART_TYPES: ArtType[] = ['COV', 'ICO', 'SCR'];

export interface ArtTarget {
  label: string;
  path: string;
  gameId: string;
  system: 'PS1' | 'PS2';
  saveAsName?: string;
}

/**
 * Games in a scope that can have artwork fetched. Requires a resolvable game
 * ID. Regular ELF apps are always excluded (they have no artwork source);
 * PS1 POPStarter launchers (which live under APPS) are included because they
 * pull from the PS1 database via their boot ELF name.
 */
export function eligibleGamesForScope(games: Game[], scope: ArtScope): Game[] {
  return games.filter((g) => {
    if (!g.gameId) return false;
    // Unresolved or shared-serial PS1 discs never get automatic artwork.
    if (
      g.system === 'PS1' &&
      !g.isPs1Launcher &&
      g.identificationStatus !== undefined &&
      g.identificationStatus !== 'identified'
    ) {
      return false;
    }
    switch (scope) {
      case 'PS2':
        return (g.system ?? 'PS2') === 'PS2';
      case 'PS1':
        return g.system === 'PS1';
      case 'APPS':
        return g.system === 'APPS' && !!g.isPs1Launcher;
      case 'ALL':
      default:
        return g.system !== 'APPS' || !!g.isPs1Launcher;
    }
  });
}

export function artTargetsForScope(
  games: Game[],
  scope: ArtScope,
  opts?: { onlyMissing?: boolean; artTypes?: ArtType[] },
): ArtTarget[] {
  const types = opts?.artTypes?.length ? opts.artTypes : DEFAULT_ART_TYPES;
  return eligibleGamesForScope(games, scope)
    .filter((g) => {
      if (!opts?.onlyMissing) return true;
      return (
        existingArtTypesForGame(g, types).length < types.length
      );
    })
    .map((g) => {
      const isPs1Launcher = g.system === 'APPS' && !!g.isPs1Launcher;
      return {
        label: g.title || g.gameId || g.filename,
        path: g.path,
        gameId: g.gameId,
        system: isPs1Launcher || g.system === 'PS1' ? 'PS1' : 'PS2',
        saveAsName: isPs1Launcher ? g.ps1LauncherBoot : g.system === 'PS1' ? g.gameId : undefined,
      };
    });
}

export function existingArtTypesForGame(
  game: Game,
  types: ArtType[],
): ArtType[] {
  const art = Array.isArray(game.art) ? game.art : [];
  const launcherBoot = game.isPs1Launcher ? game.ps1LauncherBoot : undefined;
  const acceptedNames = new Set(
    game.system === 'PS1'
      ? ps1ArtworkIdentities(game)
      : [game.gameId].filter((value): value is string => !!value),
  );

  return types.filter((type) => {
    const installedType = artSaveNameForType(type).toUpperCase();
    if (installedType === 'LGO' || installedType === 'PSBBN') {
      return art.some((a) => a.type?.toUpperCase() === installedType && a.gameId === game.gameId);
    }
    return art.some(
      (a) =>
        a.type?.toUpperCase() === installedType &&
        (launcherBoot
          ? a.name === `${launcherBoot}_${installedType}`
          : acceptedNames.has(a.gameId)),
    );
  });
}
