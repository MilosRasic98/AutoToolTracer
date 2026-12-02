import { beforeEach, describe, expect, it } from 'vitest';
import { emptyProject } from '@/core/defaults';
import { useProjectStore } from './store';

describe('project store', () => {
  beforeEach(() => {
    useProjectStore.getState().replace(emptyProject());
  });

  it('starts with an empty project', () => {
    const { project } = useProjectStore.getState();
    expect(project.version).toBe(1);
    expect(project.photos).toEqual([]);
    expect(project.tools).toEqual([]);
    expect(project.bin.unitsX).toBe(3);
  });

  it('update() mutates through an immer draft and produces a new immutable project', () => {
    const before = useProjectStore.getState().project;
    useProjectStore.getState().update((p) => {
      p.bin.unitsX = 5;
      p.bin.heightUnits = 4;
    });
    const after = useProjectStore.getState().project;
    expect(after).not.toBe(before);
    expect(after.bin.unitsX).toBe(5);
    expect(after.bin.heightUnits).toBe(4);
    expect(before.bin.unitsX).toBe(3);
    // untouched branches keep their identity (cheap selectors)
    expect(after.photos).toBe(before.photos);
    expect(Object.isFrozen(after.bin)).toBe(true);
  });

  it('notifies subscribers', () => {
    let calls = 0;
    const unsub = useProjectStore.subscribe(() => {
      calls++;
    });
    useProjectStore.getState().update((p) => {
      p.bin.wallMm = 2;
    });
    unsub();
    expect(calls).toBe(1);
  });
});
