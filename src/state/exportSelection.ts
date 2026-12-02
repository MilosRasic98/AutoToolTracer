/**
 * Which pieces of a plan to export, and the file base name that follows from it (pure: no DOM).
 *
 * The selection is kept as the set of UNTICKED piece ids: a piece that appears later is ticked by
 * default, and ids that are no longer in the plan are simply ignored.
 */
import type { BinPiece } from '@/core/types';
import { sanitizeBaseName } from './exportFiles';

/** Longest base name `sanitizeBaseName` keeps. */
export const MAX_BASE_NAME = 80;
/** The user's part of the base name always keeps at least this many characters. */
const MIN_USER_PART = 20;
/**
 * Guard only: planner piece names are at most about 49 characters and are appended whole. A longer
 * one keeps its TAIL (where "-2of4" / "-2" tell pieces apart) so the user's part keeps its minimum.
 */
const MAX_PIECE_SUFFIX = MAX_BASE_NAME - 1 - MIN_USER_PART;
const FALLBACK_BASE = sanitizeBaseName('');

type PieceRef = Pick<BinPiece, 'id'>;

/** The ticked pieces, in plan order. */
export function selectedPieces<P extends PieceRef>(pieces: readonly P[], unticked: ReadonlySet<string>): P[] {
  return pieces.filter((p) => !unticked.has(p.id));
}

/** State of the "all pieces" tick box. */
export function selectionState(pieces: readonly PieceRef[], unticked: ReadonlySet<string>): 'all' | 'some' | 'none' {
  const n = selectedPieces(pieces, unticked).length;
  if (n === pieces.length) return 'all';
  return n === 0 ? 'none' : 'some';
}

/** Tick or untick one piece. */
export function withPieceTicked(unticked: ReadonlySet<string>, id: string, ticked: boolean): Set<string> {
  const next = new Set(unticked);
  if (ticked) next.delete(id);
  else next.add(id);
  return next;
}

/** Tick (empty set) or untick every piece of the plan. */
export function withAllTicked(pieces: readonly PieceRef[], ticked: boolean): Set<string> {
  return ticked ? new Set() : new Set(pieces.map((p) => p.id));
}

/** Strip characters a sanitized name may not end with. */
function trimEnd(s: string): string {
  return s.replace(/[.-]+$/, '');
}

/** The piece's sanitized file name, whole unless absurdly long (then its tail). */
function pieceSuffix(pieceName: string): string {
  const s = sanitizeBaseName(pieceName);
  if (s.length <= MAX_PIECE_SUFFIX) return s;
  // cut the raw tail first: sanitizeBaseName itself would keep the head of a name over 80 characters
  return sanitizeBaseName(pieceName.slice(-MAX_PIECE_SUFFIX)).slice(-MAX_PIECE_SUFFIX).replace(/^[.-]+/, '') || 'piece';
}

/** `user-suffix`, with the user's part shortened (never the suffix) so it all fits in 80 characters. */
function withSuffix(rawName: string, suffix: string): string {
  const room = MAX_BASE_NAME - suffix.length - 1;
  const user = trimEnd(sanitizeBaseName(rawName).slice(0, room)) || FALLBACK_BASE.slice(0, room);
  return `${user}-${suffix}`;
}

/**
 * The base name to export under. Every piece selected: the name as typed (exactly as before).
 * One of several: the piece's file name appended ("drawer-holder-2of4"). Some: "drawer-3-pieces".
 * The result for a subset is already sanitized and stays unchanged when sanitized again.
 */
export function exportBaseName(rawName: string, pieces: readonly Pick<BinPiece, 'id' | 'name'>[], selected: readonly Pick<BinPiece, 'id' | 'name'>[]): string {
  if (selected.length === 0 || selected.length >= pieces.length) return rawName;
  if (selected.length === 1) {
    return withSuffix(rawName, pieceSuffix(selected[0]!.name));
  }
  return withSuffix(rawName, `${selected.length}-pieces`);
}
