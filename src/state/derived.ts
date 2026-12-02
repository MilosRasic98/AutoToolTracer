/**
 * Data derived from the project: cutouts in the bin frame, the build plan, layout issues and the
 * notes about seams. Cached on the identity of (tools, bin, features, regions) so every
 * component shares one computation per change.
 *
 * Features (label spots, trays, hole / slot arrays) and drawer regions (regular bins, empty
 * areas) are handed to the layout and planner modules as soon as a project has any; a project
 * without them goes through exactly the calls it always did. Regions only exist in drawer
 * projects: use `deriveProject` / `useDerived`, which leave them out for a single holder.
 */
import { useMemo } from 'react';
import type { BinPlan, BinSpec, Feature, GridRegion, PlacedCutout, Project, ToolItem } from '@/core/types';
import { buildBinPlan, seamNotes, type SeamNote } from '@/gridfinity';
import { checkLayout, collectCutouts, type LayoutIssue } from '@/layout';
import { activeRegions } from './featureGeometry';
import { useProjectStore } from './store';

export interface Derived {
  cutouts: PlacedCutout[];
  plan: BinPlan | null;
  issues: LayoutIssue[];
  /**
   * Cutouts at a seam between two printable holder pieces: 'crosses' (the cut runs on into the
   * next piece: fine, worth knowing) and 'crowds' (a thin wall at the piece face: a warning).
   */
  seamNotes: SeamNote[];
  /** set when the plan could not be built at all */
  error: string | null;
}

let lastTools: ToolItem[] | null = null;
let lastBin: BinSpec | null = null;
let lastFeatures: Feature[] | undefined;
let lastRegions: GridRegion[] | undefined;
let last: Derived | null = null;

const NONE: never[] = [];

export function derive(tools: ToolItem[], bin: BinSpec, featuresIn?: Feature[], regionsIn?: GridRegion[]): Derived {
  const features = featuresIn && featuresIn.length > 0 ? featuresIn : undefined;
  const regions = regionsIn && regionsIn.length > 0 ? regionsIn : undefined;
  if (last && lastTools === tools && lastBin === bin && lastFeatures === features && lastRegions === regions) return last;
  let cutouts: PlacedCutout[] = [];
  let plan: BinPlan | null = null;
  let issues: LayoutIssue[] = [];
  let notes: SeamNote[] = [];
  let error: string | null = null;
  try {
    cutouts = features ? collectCutouts(tools, features) : collectCutouts(tools);
    plan = regions ? buildBinPlan(bin, cutouts, regions) : buildBinPlan(bin, cutouts);
    // seams only exist between two holder pieces; a one-piece holder has nothing to note
    const holders = plan.pieces.filter((p) => p.kind !== 'bin').length;
    if (holders > 1) notes = regions ? seamNotes(bin, cutouts, regions) : seamNotes(bin, cutouts);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  try {
    issues = features || regions ? checkLayout(tools, bin, { features: features ?? NONE, regions: regions ?? NONE }) : checkLayout(tools, bin);
  } catch (e) {
    error = error ?? (e instanceof Error ? e.message : String(e));
  }
  lastTools = tools;
  lastBin = bin;
  lastFeatures = features;
  lastRegions = regions;
  last = { cutouts, plan, issues, seamNotes: notes, error };
  return last;
}

/** `derive` for a whole project (its regions count only when it is a drawer). */
export function deriveProject(project: Pick<Project, 'tools' | 'bin' | 'features' | 'regions' | 'kind'>): Derived {
  return derive(project.tools, project.bin, project.features, activeRegions(project));
}

export function useDerived(): Derived {
  const tools = useProjectStore((s) => s.project.tools);
  const bin = useProjectStore((s) => s.project.bin);
  const features = useProjectStore((s) => s.project.features);
  const regions = useProjectStore((s) => (s.project.kind === 'drawer' ? s.project.regions : NONE));
  return useMemo(() => derive(tools, bin, features, regions), [tools, bin, features, regions]);
}
