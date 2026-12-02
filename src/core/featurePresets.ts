/**
 * Catalogue of ready-made storage features (bit holders, drill indexes, battery racks, card slots,
 * label spots, trays ...) that the UI offers. Every `make()` returns a FRESH feature (new id, at
 * the bin origin, rotation 0) built from the default factories in ./defaults, with `presetId` set.
 *
 * Dimensions are the nominal sizes of the stored item; `clearanceMm` (holes) or the slot sizes
 * (which include clearance) add the play. `approximate: true` marks presets whose sizes vary by
 * product or could not be confirmed against a standard; their description says "check with
 * calipers". Sources for the verified ones are noted next to each group.
 */
import { defaultHoleArrayFeature, defaultRecessFeature, defaultSlotArrayFeature } from './defaults';
import type { Feature, HoleArrayFeature, RecessFeature, SlotArrayFeature } from './types';

export interface FeaturePreset {
  id: string;
  group: string;
  label: string;
  /** one line for the picker */
  description: string;
  /** true = sizes vary by product / not confirmed: the user should measure */
  approximate: boolean;
  make(): Feature;
}

const INCH = 25.4;
const CHECK = ' Sizes vary by product: check with calipers.';

function holes(presetId: string, name: string, over: Partial<HoleArrayFeature>): () => HoleArrayFeature {
  return () => ({ ...defaultHoleArrayFeature(), name, ...over, presetId });
}
function slots(presetId: string, name: string, over: Partial<SlotArrayFeature>): () => SlotArrayFeature {
  return () => ({ ...defaultSlotArrayFeature(), name, ...over, presetId });
}
/**
 * RecessFeature has no `presetId` field in the shared types; it is set anyway (extra runtime
 * property) so every preset-made feature can be traced back to its preset.
 */
function recess(presetId: string, use: 'label' | 'tray', name: string, over: Partial<RecessFeature>): () => RecessFeature {
  return () => ({ ...defaultRecessFeature(use), name, ...over, presetId }) as RecessFeature;
}

const range = (from: number, to: number, step: number): number[] => {
  const out: number[] = [];
  for (let v = from; v <= to + 1e-9; v += step) out.push(Math.round(v * 1000) / 1000);
  return out;
};
const inches = (sixtyFourths: number[]): number[] => sixtyFourths.map((n) => Math.round(((n * INCH) / 64) * 1000) / 1000);

export const FEATURE_PRESETS: FeaturePreset[] = [
  // ---- driver bits: 1/4" hex = 6.35 mm across flats (ISO 1173 C6.3 / E6.3); 4 mm precision bits ----
  {
    id: 'bits-hex-1-4-row',
    group: 'Driver bits',
    label: '1/4" hex bits, row of 10',
    description: 'Ten 1/4" (6.35 mm) hex driver bits standing upright, 10 mm deep.',
    approximate: false,
    make: holes('bits-hex-1-4-row', '1/4" bits', { shape: 'hex', sizesMm: Array(10).fill(6.35), rows: 1, clearanceMm: 0.35, gapMm: 2.5, depthMm: 10 }),
  },
  {
    id: 'bits-hex-1-4-block',
    group: 'Driver bits',
    label: '1/4" hex bits, 3 x 8 honeycomb',
    description: 'Twenty-four 1/4" hex bits in three staggered rows, 10 mm deep.',
    approximate: false,
    make: holes('bits-hex-1-4-block', '1/4" bits', { shape: 'hex', sizesMm: Array(8).fill(6.35), rows: 3, stagger: true, clearanceMm: 0.35, gapMm: 2.5, rowGapMm: 2.5, depthMm: 10 }),
  },
  {
    id: 'bits-hex-1-4-leaning',
    group: 'Driver bits',
    label: '1/4" hex bits, leaning 25°',
    description: 'Two rows of eight 1/4" hex bits leaning back 25° so the tips are easy to read.',
    approximate: false,
    make: holes('bits-hex-1-4-leaning', '1/4" bits (leaning)', { shape: 'hex', sizesMm: Array(8).fill(6.35), rows: 2, clearanceMm: 0.35, gapMm: 2.5, rowGapMm: 3, depthMm: 10, tiltDeg: 25 }),
  },
  {
    id: 'bits-hex-4mm',
    group: 'Driver bits',
    label: '4 mm precision bits, 2 x 12',
    description: 'Twenty-four 4 mm hex precision bits (electronics / phone repair kits), 9 mm deep.',
    approximate: false,
    make: holes('bits-hex-4mm', '4 mm bits', { shape: 'hex', sizesMm: Array(12).fill(4), rows: 2, stagger: true, clearanceMm: 0.3, gapMm: 2, rowGapMm: 2, depthMm: 9 }),
  },
  {
    id: 'bits-hex-4mm-leaning',
    group: 'Driver bits',
    label: '4 mm precision bits, leaning 20°',
    description: 'Two rows of twelve 4 mm hex precision bits leaning back 20°.',
    approximate: false,
    make: holes('bits-hex-4mm-leaning', '4 mm bits (leaning)', { shape: 'hex', sizesMm: Array(12).fill(4), rows: 2, clearanceMm: 0.3, gapMm: 2, rowGapMm: 2.5, depthMm: 9, tiltDeg: 20 }),
  },

  // ---- drills and shanks: nominal diameters ----
  {
    id: 'drills-metric-1-10',
    group: 'Drills & shanks',
    label: 'Metric drill index 1–10 mm',
    description: 'Nineteen twist drills, 1 to 10 mm in 0.5 mm steps, 15 mm deep (needs a 4-unit wide bin).',
    approximate: false,
    make: holes('drills-metric-1-10', 'Drills 1–10 mm', { shape: 'round', sizesMm: range(1, 10, 0.5), rows: 1, clearanceMm: 0.3, gapMm: 2, depthMm: 15 }),
  },
  {
    id: 'drills-metric-1-10-leaning',
    group: 'Drills & shanks',
    label: 'Metric drill index 1–10 mm, leaning 20°',
    description: 'The 1–10 mm drill index leaning back 20°, so the drills fan towards you.',
    approximate: false,
    make: holes('drills-metric-1-10-leaning', 'Drills 1–10 mm (leaning)', { shape: 'round', sizesMm: range(1, 10, 0.5), rows: 1, clearanceMm: 0.3, gapMm: 2, depthMm: 15, tiltDeg: 20 }),
  },
  {
    id: 'drills-metric-1-6',
    group: 'Drills & shanks',
    label: 'Metric drill index 1–6 mm',
    description: 'Eleven twist drills, 1 to 6 mm in 0.5 mm steps, 12 mm deep.',
    approximate: false,
    make: holes('drills-metric-1-6', 'Drills 1–6 mm', { shape: 'round', sizesMm: range(1, 6, 0.5), rows: 1, clearanceMm: 0.3, gapMm: 2, depthMm: 12 }),
  },
  {
    id: 'drills-imperial-1-16-3-8',
    group: 'Drills & shanks',
    label: 'Imperial drill index 1/16"–3/8"',
    description: 'Twenty-one drills, 1/16" to 3/8" in 1/64" steps, 15 mm deep (needs a 4–5 unit wide bin).',
    approximate: false,
    make: holes('drills-imperial-1-16-3-8', 'Drills 1/16"–3/8"', { shape: 'round', sizesMm: inches(range(4, 24, 1)), rows: 1, clearanceMm: 0.3, gapMm: 1.8, depthMm: 15 }),
  },
  {
    id: 'shanks-1-8',
    group: 'Drills & shanks',
    label: '1/8" rotary-tool bits, 3 x 12',
    description: 'Thirty-six 1/8" (3.175 mm) shank rotary-tool bits in staggered rows, 12 mm deep.',
    approximate: false,
    make: holes('shanks-1-8', '1/8" shanks', { shape: 'round', sizesMm: Array(12).fill(3.175), rows: 3, stagger: true, clearanceMm: 0.25, gapMm: 3.5, rowGapMm: 3.5, depthMm: 12 }),
  },
  {
    id: 'shanks-2-35',
    group: 'Drills & shanks',
    label: '2.35 mm shank burrs, 3 x 12',
    description: 'Thirty-six 2.35 mm (3/32") shank burrs and polishers in staggered rows, 10 mm deep.',
    approximate: false,
    make: holes('shanks-2-35', '2.35 mm shanks', { shape: 'round', sizesMm: Array(12).fill(2.35), rows: 3, stagger: true, clearanceMm: 0.25, gapMm: 3.5, rowGapMm: 3.5, depthMm: 10 }),
  },
  {
    id: 'shanks-6mm',
    group: 'Drills & shanks',
    label: '6 mm shank end mills / router bits',
    description: 'Two rows of six 6 mm shank cutters, 15 mm deep; wide gaps for the cutting heads.',
    approximate: false,
    make: holes('shanks-6mm', '6 mm shanks', { shape: 'round', sizesMm: Array(6).fill(6), rows: 2, clearanceMm: 0.3, gapMm: 6, rowGapMm: 6, depthMm: 15 }),
  },
  {
    id: 'shanks-1-4',
    group: 'Drills & shanks',
    label: '1/4" shank router bits',
    description: 'Two rows of six 1/4" (6.35 mm) shank router bits, 15 mm deep; wide gaps for the heads.',
    approximate: false,
    make: holes('shanks-1-4', '1/4" shanks', { shape: 'round', sizesMm: Array(6).fill(6.35), rows: 2, clearanceMm: 0.3, gapMm: 8, rowGapMm: 8, depthMm: 15 }),
  },
  {
    id: 'shanks-8mm',
    group: 'Drills & shanks',
    label: '8 mm shank end mills / router bits',
    description: 'Two rows of five 8 mm shank cutters, 18 mm deep; wide gaps for the cutting heads.',
    approximate: false,
    make: holes('shanks-8mm', '8 mm shanks', { shape: 'round', sizesMm: Array(5).fill(8), rows: 2, clearanceMm: 0.3, gapMm: 8, rowGapMm: 8, depthMm: 18 }),
  },

  // ---- batteries: IEC 60086-2 maximum sizes (LR6 14.5 x 50.5, LR03 10.5 x 44.5, 6LR61 48.5 x 26.5 x 17.5) ----
  {
    id: 'cells-aa',
    group: 'Batteries',
    label: 'AA cells, 2 x 6',
    description: 'Twelve AA cells (14.5 mm max. diameter) standing upright, 20 mm deep.',
    approximate: false,
    make: holes('cells-aa', 'AA cells', { shape: 'round', sizesMm: Array(6).fill(14.5), rows: 2, clearanceMm: 0.6, gapMm: 2, rowGapMm: 2, depthMm: 20 }),
  },
  {
    id: 'cells-aaa',
    group: 'Batteries',
    label: 'AAA cells, 2 x 8',
    description: 'Sixteen AAA cells (10.5 mm max. diameter) standing upright, 18 mm deep.',
    approximate: false,
    make: holes('cells-aaa', 'AAA cells', { shape: 'round', sizesMm: Array(8).fill(10.5), rows: 2, clearanceMm: 0.6, gapMm: 2, rowGapMm: 2, depthMm: 18 }),
  },
  {
    id: 'cells-18650',
    group: 'Batteries',
    label: '18650 cells, 2 x 4',
    description: 'Eight 18650 Li-ion cells (18 mm nominal, holes sized for 18.5 mm), 25 mm deep. Protected cells are thicker:' + ' check with calipers.',
    approximate: true,
    make: holes('cells-18650', '18650 cells', { shape: 'round', sizesMm: Array(4).fill(18.5), rows: 2, clearanceMm: 0.6, gapMm: 2, rowGapMm: 2, depthMm: 25 }),
  },
  {
    id: 'cells-9v',
    group: 'Batteries',
    label: '9 V batteries, 4 slots',
    description: 'Four 9 V (PP3, 26.5 x 17.5 mm) batteries standing upright, 20 mm deep.',
    approximate: false,
    make: slots('cells-9v', '9 V batteries', { count: 4, slotLengthMm: 27.3, slotWidthMm: 18.3, endRadiusMm: 1.5, gapMm: 2.5, depthMm: 20 }),
  },
  {
    id: 'cells-cr2032',
    group: 'Batteries',
    label: 'CR2032 coin cells, 8 slots',
    description: 'Eight CR2032 coin cells (20 x 3.2 mm) standing on edge, 10 mm deep.',
    approximate: false,
    make: slots('cells-cr2032', 'CR2032 cells', { count: 8, slotLengthMm: 20.8, slotWidthMm: 3.8, endRadiusMm: 0.5, gapMm: 2, depthMm: 10 }),
  },

  // ---- memory: SD Association card sizes (SD 32 x 24 x 2.1, microSD 15 x 11 x 1.0); USB plugs per USB spec ----
  {
    id: 'cards-sd',
    group: 'Memory & USB',
    label: 'SD cards, 8 slots',
    description: 'Eight full-size SD cards (24 x 2.1 mm edge) standing upright, 12 mm deep.',
    approximate: false,
    make: slots('cards-sd', 'SD cards', { count: 8, slotLengthMm: 24.8, slotWidthMm: 2.8, endRadiusMm: 0.5, gapMm: 2, depthMm: 12 }),
  },
  {
    id: 'cards-sd-leaning',
    group: 'Memory & USB',
    label: 'SD cards, 8 slots leaning 15°',
    description: 'Eight SD cards leaning back 15° so every label is readable.',
    approximate: false,
    make: slots('cards-sd-leaning', 'SD cards (leaning)', { count: 8, slotLengthMm: 24.8, slotWidthMm: 2.8, endRadiusMm: 0.5, gapMm: 2.5, depthMm: 12, tiltDeg: 15 }),
  },
  {
    id: 'cards-microsd',
    group: 'Memory & USB',
    label: 'microSD cards, 10 slots',
    description: 'Ten microSD cards (11 x 1.0 mm edge) standing upright, 7 mm deep.',
    approximate: false,
    make: slots('cards-microsd', 'microSD cards', { count: 10, slotLengthMm: 11.6, slotWidthMm: 1.6, endRadiusMm: 0.3, gapMm: 2, depthMm: 7 }),
  },
  {
    id: 'usb-a-sticks',
    group: 'Memory & USB',
    label: 'USB-A sticks, 6 slots',
    description: 'Six USB-A sticks plugged in by their 12 x 4.5 mm connector, 11 mm deep; gaps leave room for stick bodies.' + CHECK,
    approximate: true,
    make: slots('usb-a-sticks', 'USB-A sticks', { count: 6, slotLengthMm: 12.6, slotWidthMm: 5.1, endRadiusMm: 0.5, gapMm: 7, depthMm: 11 }),
  },
  {
    id: 'usb-c-sticks',
    group: 'Memory & USB',
    label: 'USB-C sticks / adapters, 6 slots',
    description: 'Six USB-C plugs (8.25 x 2.4 mm) 6.5 mm deep; gaps leave room for the bodies.' + CHECK,
    approximate: true,
    make: slots('usb-c-sticks', 'USB-C sticks', { count: 6, slotLengthMm: 8.8, slotWidthMm: 3, endRadiusMm: 1.2, gapMm: 7, depthMm: 6.5 }),
  },

  // ---- hand tools: products vary ----
  {
    id: 'pens',
    group: 'Hand tools',
    label: 'Pens, row of 8',
    description: 'Eight ballpoint pens (about 10 mm) standing upright, 20 mm deep.' + CHECK,
    approximate: true,
    make: holes('pens', 'Pens', { shape: 'round', sizesMm: Array(8).fill(10), rows: 1, clearanceMm: 0.8, gapMm: 2.5, depthMm: 20 }),
  },
  {
    id: 'markers-leaning',
    group: 'Hand tools',
    label: 'Markers, leaning 20°',
    description: 'Two rows of six markers (about 13 mm with cap) leaning back 20°, 20 mm deep.' + CHECK,
    approximate: true,
    make: holes('markers-leaning', 'Markers', { shape: 'round', sizesMm: Array(6).fill(13), rows: 2, clearanceMm: 0.8, gapMm: 2.5, rowGapMm: 3, depthMm: 20, tiltDeg: 20 }),
  },
  {
    id: 'tweezers',
    group: 'Hand tools',
    label: 'Tweezers, 6 slots',
    description: 'Six tweezers standing tips-down in 12 x 6 mm slots, 25 mm deep.' + CHECK,
    approximate: true,
    make: slots('tweezers', 'Tweezers', { count: 6, slotLengthMm: 12, slotWidthMm: 6, endRadiusMm: 2, gapMm: 3, depthMm: 25 }),
  },
  {
    id: 'hobby-knives',
    group: 'Hand tools',
    label: 'Hobby knives, 3 slots',
    description: 'Three hobby knives (#1 style, blade down) in 14 x 10 mm rounded slots, 25 mm deep.' + CHECK,
    approximate: true,
    make: slots('hobby-knives', 'Hobby knives', { count: 3, slotLengthMm: 14, slotWidthMm: 10, endRadiusMm: 5, gapMm: 4, depthMm: 25 }),
  },
  {
    id: 'needle-files',
    group: 'Hand tools',
    label: 'Needle files, leaning 15°',
    description: 'Ten needle files tip-down in 6 mm holes leaning back 15°, 25 mm deep.' + CHECK,
    approximate: true,
    make: holes('needle-files', 'Needle files', { shape: 'round', sizesMm: Array(10).fill(6), rows: 1, clearanceMm: 0.5, gapMm: 2.5, depthMm: 25, tiltDeg: 15 }),
  },

  // ---- soldering / 3D printing ----
  {
    id: 'solder-tips-t18',
    group: 'Soldering & 3D printing',
    label: 'Soldering-iron tips (T18 style), 2 x 6',
    description: 'Twelve slip-on soldering tips (sleeve about 6.5 mm) standing upright, 15 mm deep.' + CHECK,
    approximate: true,
    make: holes('solder-tips-t18', 'Soldering tips', { shape: 'round', sizesMm: Array(6).fill(6.5), rows: 2, clearanceMm: 0.5, gapMm: 3, rowGapMm: 3, depthMm: 15 }),
  },
  {
    id: 'solder-tips-cartridge',
    group: 'Soldering & 3D printing',
    label: 'Cartridge tips (TS100 / Pinecil style), 8',
    description: 'Eight cartridge tips (shaft about 5 mm) standing upright, 25 mm deep.' + CHECK,
    approximate: true,
    make: holes('solder-tips-cartridge', 'Cartridge tips', { shape: 'round', sizesMm: Array(8).fill(5), rows: 1, clearanceMm: 0.5, gapMm: 4, depthMm: 25 }),
  },
  {
    id: 'nozzles-m6',
    group: 'Soldering & 3D printing',
    label: '3D-printer nozzles (M6), 3 x 10',
    description: 'Thirty M6 nozzles (E3D V6 / MK8 / Volcano) screwed-thread down, 6 mm deep; room for the 7 mm hex.',
    approximate: false,
    make: holes('nozzles-m6', 'Nozzles', { shape: 'round', sizesMm: Array(10).fill(6), rows: 3, stagger: true, clearanceMm: 0.3, gapMm: 3.5, rowGapMm: 3.5, depthMm: 6 }),
  },

  // ---- sockets and keys ----
  {
    id: 'sockets-1-4-metric',
    group: 'Sockets & keys',
    label: '1/4" drive sockets 4–13 mm',
    description: 'Eleven 1/4" drive sockets as round pockets (outside diameters about 12–18 mm), 10 mm deep.' + CHECK,
    approximate: true,
    make: holes('sockets-1-4-metric', '1/4" sockets', { shape: 'round', sizesMm: [11.8, 11.8, 11.8, 11.8, 11.8, 12.5, 13.5, 14.5, 16, 17, 18], rows: 1, clearanceMm: 0.6, gapMm: 2, depthMm: 10 }),
  },
  {
    id: 'hex-keys-metric',
    group: 'Sockets & keys',
    label: 'Metric hex keys 1.5–10 mm',
    description: 'Nine metric hex keys (1.5, 2, 2.5, 3, 4, 5, 6, 8, 10 mm across flats), long arm down, 15 mm deep.',
    approximate: false,
    make: holes('hex-keys-metric', 'Hex keys (mm)', { shape: 'hex', sizesMm: [1.5, 2, 2.5, 3, 4, 5, 6, 8, 10], rows: 1, clearanceMm: 0.3, gapMm: 4, depthMm: 15 }),
  },
  {
    id: 'hex-keys-imperial',
    group: 'Sockets & keys',
    label: 'Imperial hex keys 5/64"–3/8"',
    description: 'Eleven imperial hex keys (5/64" to 3/8" across flats), long arm down, 15 mm deep.',
    approximate: false,
    make: holes('hex-keys-imperial', 'Hex keys (in)', { shape: 'hex', sizesMm: inches([5, 6, 7, 8, 9, 10, 12, 14, 16, 20, 24]), rows: 1, clearanceMm: 0.3, gapMm: 4, depthMm: 15 }),
  },

  // ---- labels: Brother TZe / P-touch tape widths 9 / 12 / 18 / 24 mm; trays ----
  ...[9, 12, 18, 24].map(
    (tape): FeaturePreset => ({
      id: `label-tape-${tape}`,
      group: 'Labels & trays',
      label: `Label spot for ${tape} mm tape`,
      description: `A 0.6 mm deep spot that locates a ${tape} mm label-maker label (50 mm long).`,
      approximate: false,
      make: recess(`label-tape-${tape}`, 'label', `Label ${tape} mm`, { widthMm: 50, heightMm: tape + 1, cornerRadiusMm: 1, depthMm: 0.6 }),
    }),
  ),
  {
    id: 'tray-parts',
    group: 'Labels & trays',
    label: 'Parts tray 60 x 40 mm',
    description: 'A 12 mm deep loose-parts tray with rounded corners.',
    approximate: false,
    make: recess('tray-parts', 'tray', 'Parts tray', { widthMm: 60, heightMm: 40, cornerRadiusMm: 4, depthMm: 12 }),
  },
  {
    id: 'tray-small',
    group: 'Labels & trays',
    label: 'Small tray 30 x 30 mm',
    description: 'A 10 mm deep tray for screws, nuts or SMD reels of loose parts.',
    approximate: false,
    make: recess('tray-small', 'tray', 'Small tray', { widthMm: 30, heightMm: 30, cornerRadiusMm: 5, depthMm: 10 }),
  },
  {
    id: 'tray-long',
    group: 'Labels & trays',
    label: 'Long tray 100 x 25 mm',
    description: 'A 15 mm deep channel for cable ties, standoffs or long loose parts.',
    approximate: false,
    make: recess('tray-long', 'tray', 'Long tray', { widthMm: 100, heightMm: 25, cornerRadiusMm: 5, depthMm: 15 }),
  },
];

/** The preset with this id, if any. */
export function featurePresetById(id: string): FeaturePreset | undefined {
  return FEATURE_PRESETS.find((p) => p.id === id);
}
