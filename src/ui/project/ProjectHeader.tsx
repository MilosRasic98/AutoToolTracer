/**
 * Top of the left sidebar: which project is open. The name (click to rename), a chip with its
 * kind and size, and buttons to switch project and to open the project settings.
 */
import { useState } from 'react';
import { projectKindLabel, renameProject, useLibrary } from '@/state/library';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { IconButton, TextField } from '../components/controls';
import { Icon } from '../components/icons';
import { libraryTry } from './projectUi';

export function ProjectHeader() {
  const openId = useLibrary((s) => s.openId);
  const name = useProjectStore((s) => s.project.name);
  const kind = useProjectStore((s) => s.project.kind);
  const unitsX = useProjectStore((s) => s.project.bin.unitsX);
  const unitsY = useProjectStore((s) => s.project.bin.unitsY);
  const heightUnits = useProjectStore((s) => s.project.bin.heightUnits);
  const settingsOpen = useUi((s) => s.inspectorPanel === 'project');
  const [renaming, setRenaming] = useState(false);
  const ui = useUi.getState();

  if (!openId) {
    return (
      <div className="project-header">
        <div className="project-kicker">Project</div>
        <div className="project-name-row">
          <span className="project-name none">No project open</span>
          <IconButton icon="swap" tip="Projects" tipSide="left" small onClick={() => ui.set({ projectsOpen: true })} />
        </div>
      </div>
    );
  }
  return (
    <div className="project-header">
      <div className="project-kicker">Project</div>
      <div className="project-name-row">
        {renaming ? (
          <TextField
            value={name}
            ariaLabel="Project name"
            autoFocus
            onCommit={(v) => {
              setRenaming(false);
              void libraryTry('The project could not be renamed', () => renameProject(openId, v));
            }}
          />
        ) : (
          <button type="button" className="project-name" title={`${name} (click to rename)`} onClick={() => setRenaming(true)}>
            {name}
          </button>
        )}
        <IconButton icon="swap" tip="Switch project" tipSide="left" small onClick={() => ui.set({ projectsOpen: true })} />
        <IconButton
          icon="gear"
          tip="Project settings"
          tipSide="left"
          small
          active={settingsOpen}
          onClick={() => ui.set({ inspectorPanel: settingsOpen ? 'selection' : 'project', view: 'workbench' })}
        />
      </div>
      <div className="project-chips">
        <span className="chip" title={kind === 'drawer' ? 'A fixed grid for a whole drawer' : 'The grid is fitted to its tools'}>
          <Icon name={kind === 'drawer' ? 'drawer' : 'holder'} />
          {projectKindLabel({ kind, unitsX, unitsY, heightUnits })}
        </span>
      </div>
    </div>
  );
}
