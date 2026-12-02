/** Inspector for the selected photo: reference coin, scale read-out, detection controls. */
import { COIN_PRESETS } from '@/core/coins';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import type { PhotoRecord } from '@/core/types';
import { clearStrokes, patchSeg, resetSeg, setCoinDiameter, setCoinOverride } from '@/state/actions';
import { coinCalibrationSource } from '@/state/coinCalibration';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { estimateCameraTiltDeg, tiltRectificationWeight } from '@/vision/calibration';
import { Button, Note, NumberField, Section, SliderField, SwitchField } from '../components/controls';

function tiltVerdict(photo: PhotoRecord): { kind: 'ok' | 'info' | 'warn'; text: string } | null {
  const cal = photo.calibration;
  if (!cal) return null;
  const sized = photo.size.width > 0 && photo.size.height > 0;
  // How much of the coin's flattening the calibration actually corrects (0 = treated as a circle,
  // 1 = fully rectified) and the camera tilt that would explain it, both from the vision module:
  // a coin away from the photo's centre looks a little oval even from straight above.
  const weight = tiltRectificationWeight(cal.ellipse, 'auto', sized ? { imageSize: photo.size } : {});
  const deg = sized ? estimateCameraTiltDeg(cal.ellipse, photo.size) : cal.tiltDeg;
  const about = `about ${deg < 1 ? 'less than 1' : deg.toFixed(0)}°`;
  // The calibration skips tilt correction for a low-confidence automatic coin ('never').
  const tilt = coinCalibrationSource(photo.coinOverride, photo.analysis?.coin ?? null)?.tilt ?? 'auto';
  if (tilt === 'never' && weight > 0)
    return { kind: 'info', text: 'The coin ring is a low-confidence guess, so no tilt correction is applied. Set the ring first.' };
  if (weight <= 0) return { kind: 'ok', text: `The photo looks top-down (${about} of camera tilt at most). The coin is treated as a perfect circle.` };
  // The estimate is a lower bound on the tilt.
  const atLeast = `about ${deg < 1 ? '1' : deg.toFixed(0)}° or more`;
  if (weight < 1)
    return { kind: 'info', text: `The coin looks slightly oval (${atLeast} of camera tilt). This is partly corrected.` };
  return {
    kind: 'warn',
    text: `The camera was tilted ${atLeast}. Sizes are fully corrected near the coin, but a tilted photo distorts tools far from it: retake it from straight above for an accurate fit.`,
  };
}

export function PhotoInspector({ photo }: { photo: PhotoRecord }) {
  const toolCount = useProjectStore((s) => s.project.tools.filter((t) => t.photoId === photo.id).length);
  const busy = useUi((s) => !!s.busyPhotos[photo.id]);
  const preset = COIN_PRESETS.find((c) => Math.abs(c.diameterMm - photo.coinDiameterMm) < 1e-6);
  const cal = photo.calibration;
  const analysis = photo.analysis;
  const verdict = tiltVerdict(photo);
  const seg = photo.seg;
  const changed =
    seg.sensitivity !== DEFAULT_SEG_PARAMS.sensitivity ||
    seg.shadowRejection !== DEFAULT_SEG_PARAMS.shadowRejection ||
    seg.cleanup !== DEFAULT_SEG_PARAMS.cleanup ||
    seg.refine !== DEFAULT_SEG_PARAMS.refine;
  const blobs = analysis?.blobs.filter((b) => b.kind !== 'coin') ?? [];
  const hasCoin = !!(photo.coinOverride ?? analysis?.coin);
  // The detector adds its own warning for tilted photos; do not say the same thing twice.
  const detectorMentionsTilt = (analysis?.warnings ?? []).some((w) => /tilt|angle/i.test(w));

  return (
    <>
      <Section title="Reference coin">
        <div className="field">
          <label htmlFor="coin-preset">Coin</label>
          <select
            id="coin-preset"
            className="select"
            style={{ width: 168 }}
            value={preset?.id ?? 'custom'}
            onChange={(e) => {
              const p = COIN_PRESETS.find((c) => c.id === e.target.value);
              if (p) setCoinDiameter(photo.id, p.diameterMm);
            }}
          >
            {!preset && <option value="custom">Custom size</option>}
            {COIN_PRESETS.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} · {c.diameterMm} mm
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <span className="label">Diameter</span>
          <NumberField
            value={photo.coinDiameterMm}
            min={5}
            max={80}
            step={0.05}
            decimals={2}
            unit="mm"
            ariaLabel="Coin diameter"
            onChange={(v) => setCoinDiameter(photo.id, v)}
          />
        </div>
        <div className="hint">Any round object of known size works: measure it with calipers and type the diameter.</div>
        <div style={{ marginTop: 8 }}>
          {!analysis && <Note>{busy ? 'Looking for the coin…' : 'Waiting for the first detection.'}</Note>}
          {analysis && !hasCoin && (
            <Note kind="error">
              No coin was found, so nothing has a size yet. Choose the coin tool (the crosshair) above the photo and click on the coin.
            </Note>
          )}
          {analysis && hasCoin && photo.coinOverride && (
            <Note>
              The coin marker was set by hand.{' '}
              <button type="button" className="linklike" onClick={() => setCoinOverride(photo.id, null)}>
                Back to automatic
              </button>
            </Note>
          )}
          {analysis && hasCoin && !photo.coinOverride && analysis.coin && (
            <Note kind={analysis.coin.score >= 0.5 ? 'ok' : 'warn'}>
              Coin found automatically{analysis.coin.score < 0.5 ? ', but with low confidence: check the blue ring sits on its outer edge' : ''}. Drag the ring's handles to correct it.
            </Note>
          )}
        </div>
        <div style={{ marginTop: 8 }}>
          <Button small icon="target" onClick={() => useUi.getState().set({ photoTool: 'pickCoin' })}>
            Pick the coin in the photo
          </Button>
        </div>
      </Section>

      <Section title="Scale">
        {cal ? (
          <>
            <dl className="facts">
              <dt>Scale</dt>
              <dd>{cal.mmPerPx.toFixed(4)} mm per px</dd>
              <dt>Resolution</dt>
              <dd>{(1 / cal.mmPerPx).toFixed(2)} px per mm</dd>
              <dt>Photo covers</dt>
              <dd>
                {(photo.size.width * cal.mmPerPx).toFixed(0)} × {(photo.size.height * cal.mmPerPx).toFixed(0)} mm
              </dd>
              <dt>Coin in the photo</dt>
              <dd>
                {(cal.ellipse.rx * 2).toFixed(1)} × {(cal.ellipse.ry * 2).toFixed(1)} px
              </dd>
            </dl>
            {verdict && (verdict.kind === 'ok' || !detectorMentionsTilt) && (
              <div style={{ marginTop: 8 }}>
                <Note kind={verdict.kind}>{verdict.text}</Note>
              </div>
            )}
            <div className="hint">Check it: use the ruler above the photo on something you can measure with calipers.</div>
          </>
        ) : (
          <div className="empty">No scale yet: it comes from the coin.</div>
        )}
        {(analysis?.warnings ?? []).map((w, i) => (
          <div key={i} style={{ marginTop: 5 }}>
            <Note kind="warn">{w}</Note>
          </div>
        ))}
      </Section>

      <Section
        title="Detection"
        actions={
          <Button small icon="reset" disabled={!changed} onClick={() => resetSeg(photo.id)} tipSide="left" tip="Back to automatic settings">
            Reset
          </Button>
        }
      >
        <div className="hint" style={{ marginTop: 0 }}>
          Detection is automatic and re-runs when you change something. {analysis ? `${blobs.length} ${blobs.length === 1 ? 'object' : 'objects'} found, ${toolCount} used as ${toolCount === 1 ? 'a tool' : 'tools'}.` : ''}
        </div>
        <SliderField
          label="Sensitivity"
          value={seg.sensitivity}
          min={0}
          max={1}
          step={0.01}
          hint="Higher picks up fainter parts of a tool (and more clutter). 0.5 is automatic."
          onChange={(v) => patchSeg(photo.id, { sensitivity: v })}
        />
        <SliderField
          label="Shadow rejection"
          value={seg.shadowRejection}
          min={0}
          max={1}
          step={0.01}
          hint="Higher ignores more of the soft shadow next to a tool. Too high can eat dark tools."
          onChange={(v) => patchSeg(photo.id, { shadowRejection: v })}
        />
        <SliderField
          label="Clean-up"
          value={seg.cleanup}
          min={0}
          max={1}
          step={0.01}
          hint="Removes specks and closes pinholes. Lower keeps fine detail."
          onChange={(v) => patchSeg(photo.id, { cleanup: v })}
        />
        <div style={{ marginTop: 8 }}>
          <SwitchField
            label="Refine edges (slower)"
            checked={seg.refine === 'grabcut'}
            onChange={(v) => patchSeg(photo.id, { refine: v ? 'grabcut' : 'none' })}
            hint="Runs GrabCut on the result: can hug edges better on busy backgrounds."
          />
        </div>
      </Section>

      <Section
        title="Corrections"
        actions={
          <Button small icon="trash" disabled={photo.strokes.length === 0} onClick={() => clearStrokes(photo.id)} tipSide="left" tip="Remove every brush stroke">
            Clear
          </Button>
        }
      >
        <div className="empty" style={{ color: 'var(--text-2)' }}>
          {photo.strokes.length === 0
            ? 'No brush strokes. If a shadow was picked up or part of a tool was missed, paint over it with the brushes above the photo.'
            : `${photo.strokes.length} brush ${photo.strokes.length === 1 ? 'stroke' : 'strokes'}.`}
        </div>
        <div className="hint">Click an outline in the photo to use it as a tool or to stop using it.</div>
      </Section>
    </>
  );
}
