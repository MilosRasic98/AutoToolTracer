/** Inspector shown when nothing is selected: the bin itself. */
import { LIP_TOP_MM } from '@/gridfinity';
import { useDerived } from '@/state/derived';
import { pieceFitsBed } from '@/state/exportFiles';
import { usePreview } from '@/state/previewMeshes';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { Button, Note, Section } from '../components/controls';
import { Icon } from '../components/icons';
import { LiveBinFields } from '../project/ProjectSettings';

export function BinInspector() {
  const bin = useProjectStore((s) => s.project.bin);
  const kind = useProjectStore((s) => s.project.kind);
  const toolCount = useProjectStore((s) => s.project.tools.length);
  const { plan } = useDerived();
  // The volume is measured on the preview mesh: only show it while that mesh is the current bin.
  const volume = usePreview((s) => (s.plan === plan && !s.busy ? s.volumeMm3 : null));
  const previewFailed = usePreview((s) => !!s.error);
  const pieces = plan?.pieces ?? [];
  const tooBig = pieces.filter((p) => !pieceFitsBed(p, bin.bedSizeMm));

  return (
    <>
      <Section
        title={kind === 'drawer' ? 'Drawer' : 'Bin'}
        actions={
          <Button small icon="gear" onClick={() => useUi.getState().set({ inspectorPanel: 'project' })} tip="Name, kind and the pocket settings every tool inherits" tipSide="left">
            Project settings
          </Button>
        }
      >
        {toolCount > 0 ? (
          <div className="tip-box">
            <Icon name="hand" />
            <div>
              <strong>Click a tool</strong> on the bin, or in the list on the left, to open its pocket settings: depth, clearance, finger
              cutouts, rotation.
            </div>
          </div>
        ) : (
          <div className="hint" style={{ marginTop: 0 }}>
            Nothing is selected, so this panel shows the {kind === 'drawer' ? 'drawer' : 'bin'}. Once there are tools, clicking one opens its pocket
            settings here.
          </div>
        )}
      </Section>

      <LiveBinFields />

      <Section title="Result">
        {plan ? (
          <>
            <dl className="facts">
              <dt>Outer size</dt>
              <dd>
                {(bin.unitsX * 42 - 0.5).toFixed(1)} × {(bin.unitsY * 42 - 0.5).toFixed(1)} mm
              </dd>
              <dt>Height</dt>
              <dd>
                {plan.heightMm} mm{bin.stackingLip ? ` + ${LIP_TOP_MM.toFixed(1)} mm lip` : ''}
              </dd>
              <dt>Pieces</dt>
              <dd>{pieces.length === 0 ? 'none: no cell of the grid is part of the holder or a regular bin' : pieces.length}</dd>
              {pieces.length > 1 &&
                pieces.map((p) => (
                  <FactRow key={p.id} label={`· ${p.name}`} value={`${p.cell.nx}×${p.cell.ny} · ${p.sizeMm.x.toFixed(1)} × ${p.sizeMm.y.toFixed(1)} mm`} />
                ))}
              <dt>Solid volume</dt>
              <dd>{volume !== null ? `${(volume / 1000).toFixed(1)} cm³` : previewFailed ? 'not available' : 'updating…'}</dd>
            </dl>
            {tooBig.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <Note kind="warn">
                  {tooBig.length === 1 ? 'One piece is' : `${tooBig.length} pieces are`} larger than the print bed even after splitting.
                </Note>
              </div>
            )}
          </>
        ) : (
          <div className="empty">The bin could not be built with these settings.</div>
        )}
      </Section>
    </>
  );
}

function FactRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt style={{ paddingLeft: 6 }}>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}
