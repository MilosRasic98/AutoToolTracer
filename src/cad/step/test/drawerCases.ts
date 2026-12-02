/** Shared cases for the sheared-prism and regular-bin tests of both kernels. */
import { defaultStandardBinParams } from '@/core/defaults';
import type { BinSpec, GridRegion, Profile2D, Ring, StandardBinParams } from '@/core/types';

export const hexRing = (cx: number, cy: number, acrossFlats: number): Ring =>
  Array.from({ length: 6 }, (_, k) => ({
    x: cx + (acrossFlats / Math.sqrt(3)) * Math.cos((k * Math.PI) / 3),
    y: cy + (acrossFlats / Math.sqrt(3)) * Math.sin((k * Math.PI) / 3),
  }));

export const smoothBlob = (cx: number, cy: number, r: number, n: number): Ring =>
  Array.from({ length: n }, (_, k) => {
    const a = (2 * Math.PI * k) / n;
    const rr = r * (1 + 0.12 * Math.sin(3 * a));
    return { x: cx + rr * Math.cos(a), y: cy + rr * Math.sin(a) };
  });

const rrArea = (w: number, h: number, r: number) => w * h - (4 - Math.PI) * r * r;

/** Profiles for sheared prisms; `area` = exact area of the intended shape (null: no closed form). */
export const SHEAR_CASES: { name: string; profile: Profile2D; area: number | null }[] = [
  { name: 'circle', profile: { kind: 'circle', cx: 30, cy: 22, r: 5 }, area: Math.PI * 25 },
  { name: 'rounded rect (rotated)', profile: { kind: 'roundedRect', cx: 40, cy: 21, w: 14, h: 8, r: 2, rotationDeg: 25 }, area: rrArea(14, 8, 2) },
  { name: 'hard polygon (hex)', profile: { kind: 'polygon', smooth: false, poly: { outer: hexRing(42, 20, 9), holes: [] } }, area: (Math.sqrt(3) / 2) * 81 },
  {
    name: 'smooth polygon with an island',
    profile: { kind: 'polygon', smooth: true, poly: { outer: smoothBlob(44, 21, 9, 400), holes: [smoothBlob(44, 21, 3.5, 160).reverse()] } },
    area: null,
  },
];

export const binRegion = (nx: number, ny: number, p: Partial<StandardBinParams>, id = 'b'): GridRegion => ({
  id,
  name: id,
  kind: 'bin',
  cell: { i0: 0, j0: 0, nx, ny },
  bin: { ...defaultStandardBinParams(), ...p },
});

/** [name, nx, ny, bin params, bin spec overrides] */
export const BIN_CASES: [string, number, number, Partial<StandardBinParams>, Partial<BinSpec>][] = [
  ['1x1 plain', 1, 1, {}, {}],
  ['1x1 lip + magnets + label tab', 1, 1, { labelTab: true }, { stackingLip: true, magnetHoles: true }],
  ['3x2 / 1x1 compartments, lip', 3, 2, {}, { stackingLip: true }],
  ['3x2 / 3x1 compartments, label tab', 3, 2, { compartmentsX: 3, labelTab: true, labelTabDepthMm: 10 }, { magnetHoles: true, screwHoles: true }],
  ['3x2 / 2x2 compartments, lip + label tab + magnets', 3, 2, { compartmentsX: 2, compartmentsY: 2, labelTab: true }, { stackingLip: true, magnetHoles: true }],
];
