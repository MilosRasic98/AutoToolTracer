/** Coin scenes for the vision regression tests, drawn independently of tests/vision/synth.ts. */
import type { RgbaImage } from '@/core/types';
import {
  box,
  capsule,
  circle,
  coinLayers,
  discShadow,
  lin3,
  plainTable,
  render,
  sdfShadow,
  subtract,
  union,
  type Layer,
  type Rgb,
  type SceneDef,
  type ShadowLayer,
} from './scene';

export interface CoinCase {
  name: string;
  img: RgbaImage;
  truth: { cx: number; cy: number; r: number } | null;
  /** other coins present (truth) */
  others?: { cx: number; cy: number; r: number }[];
}

export type CoinStyle = 'silverOnDark' | 'brassOnWood' | 'faint' | 'relief' | 'contactShadow' | 'wall' | 'castShadow' | 'nickelOnWhite';

export function coinScene(style: CoinStyle, r: number, opts: { W?: number; H?: number; cx?: number; cy?: number; seed?: number; noise?: number; psf?: number } = {}): CoinCase {
  const W = opts.W ?? 1500;
  const H = opts.H ?? 2000;
  const cx = opts.cx ?? W * 0.3 + 0.37;
  const cy = opts.cy ?? H * 0.3 + 0.61;
  const seed = opts.seed ?? 1;
  let table: Rgb = [200, 172, 135];
  let face: Rgb = [185, 185, 180];
  let rim: Rgb | undefined;
  const shadows: ShadowLayer[] = [];
  let groove = false;
  let relief = 0;
  let wall: { dx: number; dy: number; color: Rgb } | undefined;
  switch (style) {
    case 'silverOnDark':
      table = [55, 58, 66];
      face = [175, 175, 172];
      rim = [200, 200, 196];
      break;
    case 'brassOnWood':
      table = [196, 166, 124];
      face = [184, 150, 84];
      rim = [200, 168, 100];
      groove = true;
      relief = 6;
      break;
    case 'faint':
      table = [170, 170, 170];
      face = [180, 180, 178];
      break;
    case 'nickelOnWhite':
      table = [236, 236, 234];
      face = [196, 196, 196];
      rim = [228, 228, 226];
      groove = true;
      relief = 5;
      break;
    case 'relief':
      table = [120, 110, 100];
      face = [170, 170, 165];
      rim = [205, 205, 200];
      groove = true;
      relief = 12;
      break;
    case 'contactShadow':
      table = [205, 180, 145];
      face = [190, 190, 186];
      rim = [215, 215, 210];
      groove = true;
      shadows.push(discShadow(cx, cy, r, 0.04 * r, 0.03 * r, Math.max(1.5, 0.03 * r), 0.55));
      break;
    case 'castShadow':
      table = [205, 180, 145];
      face = [190, 190, 186];
      rim = [215, 215, 210];
      shadows.push(discShadow(cx, cy, r, 0.12 * r, 0.1 * r, 0.12 * r, 0.4));
      shadows.push(discShadow(cx, cy, r, 0.015 * r, 0.015 * r, Math.max(1, 0.02 * r), 0.35));
      break;
    case 'wall': {
      table = [205, 180, 145];
      face = [190, 190, 186];
      rim = [212, 212, 208];
      // wall towards the image centre (top face displaced away from the centre = bottom face towards it)
      const dx = W / 2 - cx;
      const dy = H / 2 - cy;
      const n = Math.hypot(dx, dy);
      wall = { dx: ((0.05 * r) * dx) / n, dy: ((0.05 * r) * dy) / n, color: [120, 118, 112] };
      shadows.push(discShadow(cx, cy, r, 0.02 * r, 0.02 * r, Math.max(1.5, 0.03 * r), 0.4));
      break;
    }
  }
  const def: SceneDef = {
    width: W,
    height: H,
    table: plainTable(table, 0.15, seed, 0.03),
    shadows,
    layers: coinLayers({ cx, cy, r, face, rim, groove, relief, wall, seed }),
    psfSigma: opts.psf ?? 0.9,
    noise: opts.noise ?? 2.5,
    seed,
  };
  // add a dark tool somewhere so the scene is realistic
  const tsdf = capsule(W * 0.55, H * 0.55, W * 0.8, H * 0.85, 0.03 * W);
  const tcol = lin3([45, 45, 50]);
  def.layers.push({ sdf: tsdf, color: () => tcol, bbox: [W * 0.5, H * 0.5, W * 0.85, H * 0.9] });
  def.shadows.push(sdfShadow(tsdf, 6, 8, 14, 0.4, [W * 0.5, H * 0.5, W * 0.85, H * 0.9]));
  return { name: `${style} r=${r}`, img: render(def), truth: { cx, cy, r } };
}

/** Coin plus competing round tool parts. */
export function competitorScene(kind: 'washer' | 'socket' | 'pivot' | 'twoCoins' | 'noCoin' | 'occluded' | 'border', r = 70): CoinCase {
  const W = 1500;
  const H = 2000;
  const table: Rgb = [200, 172, 135];
  const layers: Layer[] = [];
  const shadows: ShadowLayer[] = [];
  const steel = lin3([150, 152, 158]);
  const dark = lin3([45, 45, 50]);
  let truth: CoinCase['truth'] = { cx: 400.3, cy: 500.7, r };
  const others: { cx: number; cy: number; r: number }[] = [];
  const coin = (cx: number, cy: number, rr: number) =>
    coinLayers({ cx, cy, r: rr, face: [185, 185, 180], rim: [205, 205, 200], groove: true, relief: 5 });
  switch (kind) {
    case 'washer': {
      layers.push(...coin(truth.cx, truth.cy, r));
      const w = subtract(circle(1000, 1300, 1.4 * r), circle(1000, 1300, 0.55 * r));
      layers.push({ sdf: w, color: () => steel, bbox: [1000 - 1.5 * r, 1300 - 1.5 * r, 1000 + 1.5 * r, 1300 + 1.5 * r] });
      break;
    }
    case 'socket': {
      layers.push(...coin(truth.cx, truth.cy, r));
      // socket seen from the top: round outer, dark hex hole
      const s = circle(1000, 1300, 1.1 * r);
      layers.push({ sdf: s, color: () => steel, bbox: [1000 - 1.2 * r, 1300 - 1.2 * r, 1000 + 1.2 * r, 1300 + 1.2 * r] });
      const hex = (x: number, y: number) => {
        let m = -Infinity;
        for (let k = 0; k < 6; k++) {
          const a = (k * Math.PI) / 3;
          m = Math.max(m, (x - 1000) * Math.cos(a) + (y - 1300) * Math.sin(a) - 0.6 * r);
        }
        return m;
      };
      layers.push({ sdf: hex, color: () => dark, bbox: [1000 - r, 1300 - r, 1000 + r, 1300 + r] });
      shadows.push(discShadow(1000, 1300, 1.1 * r, 8, 10, 14, 0.4));
      break;
    }
    case 'pivot': {
      layers.push(...coin(truth.cx, truth.cy, r));
      // pliers: two handles + a round pivot bolt slightly lighter
      const handles = union(capsule(1000, 1100, 800, 1800, 30), capsule(1000, 1100, 1150, 1800, 30), capsule(1000, 1100, 960, 850, 28), capsule(1000, 1100, 1040, 850, 28));
      layers.push({ sdf: handles, color: () => dark, bbox: [740, 800, 1200, 1850] });
      layers.push({ sdf: circle(1000, 1100, 0.75 * r), color: () => steel, bbox: [1000 - r, 1100 - r, 1000 + r, 1100 + r] });
      layers.push({ sdf: circle(1000, 1100, 0.3 * r), color: () => lin3([110, 110, 115]), bbox: [1000 - r, 1100 - r, 1000 + r, 1100 + r] });
      shadows.push(sdfShadow(handles, 6, 8, 14, 0.4, [740, 800, 1200, 1850]));
      break;
    }
    case 'twoCoins': {
      layers.push(...coin(truth.cx, truth.cy, r));
      layers.push(...coin(1050.2, 1400.4, 0.8 * r));
      others.push({ cx: 1050.2, cy: 1400.4, r: 0.8 * r });
      break;
    }
    case 'noCoin': {
      truth = null;
      const handles = union(capsule(500, 600, 900, 1600, 30));
      layers.push({ sdf: handles, color: () => dark, bbox: [450, 550, 950, 1650] });
      break;
    }
    case 'occluded': {
      layers.push(...coin(truth.cx, truth.cy, r));
      // a tool lying over ~20 % of the coin
      const t = box(truth.cx + 0.95 * r, truth.cy + 300, 0.35 * r, 400, 0);
      layers.push({ sdf: t, color: () => dark, bbox: [truth.cx + 0.5 * r, truth.cy - 200, truth.cx + 1.4 * r, truth.cy + 700] });
      break;
    }
    case 'border': {
      truth = { cx: r + 4.3, cy: 900.5, r };
      layers.push(...coin(truth.cx, truth.cy, r));
      break;
    }
  }
  const def: SceneDef = { width: W, height: H, table: plainTable(table, 0.15, 3, 0.03), shadows, layers, psfSigma: 0.9, noise: 2.5, seed: 2 };
  return { name: `${kind} r=${r}`, img: render(def), truth, others };
}
