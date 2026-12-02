/**
 * The quarter turn (the "Rotate 90°" buttons and the R key) goes the way its icon's arrow points:
 * clockwise as seen on the bin, which in the y-up millimetre frame LOWERS the angle. Shift turns
 * it back (counter-clockwise, raises the angle).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, emptyProject } from '@/core/defaults';
import type { Feature, Project, ToolItem } from '@/core/types';
import { demoTools } from './actions';
import { addFeature, attachFeature, blankFeature } from './features';
import { quarterTurnDeg, rotateQuarter, rotateSelectedQuarter } from './items';
import { getProject, useProjectStore } from './store';
import { useUi } from './ui';

const feature = (id: string): Feature => getProject().features.find((f) => f.id === id)!;
const tool = (id: string): ToolItem => getProject().tools.find((t) => t.id === id)!;

function loadDrawer(): ToolItem[] {
  const tools = demoTools().map((t, i) => ({ ...t, placement: { x: 60 + i * 80, y: 60, rotationDeg: 10, flipped: false } }));
  const patch: Partial<Project> = { kind: 'drawer', tools, bin: { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 3 } };
  useProjectStore.getState().replace({ ...emptyProject(), ...patch });
  useUi.getState().select(null);
  return getProject().tools;
}

beforeEach(() => {
  loadDrawer();
});

describe('quarter turn direction', () => {
  it('is clockwise (-90) by default and counter-clockwise (+90) reversed', () => {
    expect(quarterTurnDeg()).toBe(-90);
    expect(quarterTurnDeg(true)).toBe(90);
  });

  it('turns a tool clockwise, and back with reverse', () => {
    const id = getProject().tools[0]!.id;
    const ref = { kind: 'tool' as const, id };
    rotateQuarter(ref);
    expect(tool(id).placement!.rotationDeg).toBe(-80);
    rotateQuarter(ref, true);
    expect(tool(id).placement!.rotationDeg).toBe(10);
    useUi.getState().select(ref);
    expect(rotateSelectedQuarter()).toBe(true);
    expect(tool(id).placement!.rotationDeg).toBe(-80);
    expect(rotateSelectedQuarter(true)).toBe(true);
    expect(tool(id).placement!.rotationDeg).toBe(10);
  });

  it('turns a free hole array clockwise, and back with reverse', () => {
    const id = addFeature(blankFeature('holes'));
    const r0 = feature(id).rotationDeg;
    useUi.getState().select({ kind: 'feature', id });
    expect(rotateSelectedQuarter()).toBe(true);
    expect(feature(id).rotationDeg).toBe(r0 - 90);
    rotateQuarter({ kind: 'feature', id }, true);
    expect(feature(id).rotationDeg).toBe(r0);
  });

  it('turns a feature on a flipped tool clockwise on the bin (its stored angle counts the other way)', () => {
    const parent = getProject().tools[1]!;
    useProjectStore.getState().replace({
      ...getProject(),
      tools: getProject().tools.map((t) => (t.id === parent.id ? { ...t, placement: { ...t.placement!, rotationDeg: 0, flipped: true } } : t)),
    });
    const id = addFeature(blankFeature('holes'));
    attachFeature(id, parent.id);
    const r0 = feature(id).rotationDeg;
    rotateQuarter({ kind: 'feature', id });
    // bin angle = parent - stored on a flipped parent, so clockwise on the bin raises the stored angle
    expect(feature(id).rotationDeg).toBe(r0 + 90);
    rotateQuarter({ kind: 'feature', id }, true);
    expect(feature(id).rotationDeg).toBe(r0);
  });

  it('does nothing with nothing selected', () => {
    expect(rotateSelectedQuarter()).toBe(false);
  });
});
