/** Small shared controls: buttons, number fields that never emit NaN, sliders, switches, sections. */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { clampNumber, commitNumberText, formatNumber, type NumberSpec } from '@/state/numberInput';
import { Icon } from './icons';

export function IconButton(props: {
  icon: string;
  tip: string;
  /** Gets the click event, for modifier keys (Shift-click). */
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  active?: boolean;
  disabled?: boolean;
  small?: boolean;
  tipSide?: 'left' | 'right';
  danger?: boolean;
}) {
  const cls = ['icon-btn', props.active ? 'active' : '', props.small ? 'small' : ''].filter(Boolean).join(' ');
  return (
    <button
      type="button"
      className={cls}
      data-tip={props.tip}
      data-tip-side={props.tipSide}
      aria-label={props.tip}
      aria-pressed={props.active === undefined ? undefined : props.active}
      disabled={props.disabled}
      style={props.danger ? { color: 'var(--danger)' } : undefined}
      onClick={(e) => {
        e.stopPropagation();
        props.onClick?.(e);
      }}
    >
      <Icon name={props.icon} />
    </button>
  );
}

export function Button(props: {
  children: ReactNode;
  onClick?: () => void;
  icon?: string;
  variant?: 'primary' | 'ghost' | 'danger';
  small?: boolean;
  block?: boolean;
  disabled?: boolean;
  tip?: string;
  tipSide?: 'left' | 'right';
}) {
  const cls = ['btn', props.variant ?? '', props.small ? 'small' : '', props.block ? 'block' : ''].filter(Boolean).join(' ');
  return (
    <button
      type="button"
      className={cls}
      onClick={props.onClick}
      disabled={props.disabled}
      data-tip={props.tip}
      data-tip-side={props.tipSide}
    >
      {props.icon && <Icon name={props.icon} />}
      {props.children}
    </button>
  );
}

/**
 * Numeric text field. The text is local state while the user types; the value reaches `onChange`
 * when they are done (Enter or leaving the field), clamped to the spec. Arrow keys step and
 * commit at once. Empty / invalid text is marked and never committed: on blur the field shows
 * the current value again. Escape abandons the edit.
 */
export function NumberField(props: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  decimals?: number;
  unit?: string;
  disabled?: boolean;
  ariaLabel?: string;
  id?: string;
  width?: number;
}) {
  const spec: NumberSpec = { min: props.min, max: props.max, integer: props.integer, decimals: props.decimals };
  const shown = formatNumber(props.value, spec);
  const [text, setText] = useState(shown);
  const [invalid, setInvalid] = useState(false);
  const editing = useRef(false);
  const abandon = useRef(false);

  // Follow outside changes (undo, the slider next to it, another field) unless the user is typing.
  useEffect(() => {
    if (!editing.current) {
      setText(shown);
      setInvalid(false);
    }
  }, [shown]);

  /** Commit the text if it is a valid number; returns the value now in effect. */
  const commit = (raw: string): number => {
    const v = commitNumberText(raw, spec);
    if (v === null) return props.value;
    if (v !== props.value) props.onChange(v);
    return v;
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const base = commitNumberText(text, spec) ?? props.value;
      const step = (props.step ?? (props.integer ? 1 : 0.1)) * (e.shiftKey ? 10 : 1);
      const v = clampNumber(base + (e.key === 'ArrowUp' ? step : -step), spec);
      editing.current = false; // the field now simply shows the stepped value
      setText(formatNumber(v, spec));
      setInvalid(false);
      if (v !== props.value) props.onChange(v);
    } else if (e.key === 'Enter') {
      const v = commit(text);
      editing.current = false;
      setText(formatNumber(v, spec));
      setInvalid(false);
      (e.target as HTMLInputElement).select();
    } else if (e.key === 'Escape') {
      abandon.current = true;
      (e.target as HTMLInputElement).blur();
    }
    e.stopPropagation();
  };

  return (
    <span className={props.unit ? 'num-field' : 'num-field no-unit'} style={props.width ? { width: props.width } : undefined}>
      <input
        id={props.id}
        className={invalid ? 'input invalid' : 'input'}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        aria-label={props.ariaLabel}
        aria-invalid={invalid}
        disabled={props.disabled}
        value={text}
        onChange={(e) => {
          editing.current = true;
          setText(e.target.value);
          setInvalid(commitNumberText(e.target.value, spec) === null);
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => {
          const v = abandon.current || !editing.current ? props.value : commit(text);
          abandon.current = false;
          editing.current = false;
          setInvalid(false);
          setText(formatNumber(v, spec));
        }}
        onKeyDown={onKey}
      />
      {props.unit && <span className="unit">{props.unit}</span>}
    </span>
  );
}

/** Label + slider + number field, all bound to one value. */
export function SliderField(props: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step: number;
  /** the number field may go beyond the slider range up to this */
  fieldMax?: number;
  unit?: string;
  decimals?: number;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="slider-field">
      <label className="label" htmlFor={id}>
        {props.label}
      </label>
      <div className="row">
        <input
          type="range"
          min={props.min}
          max={props.max}
          step={props.step}
          value={Math.min(props.max, Math.max(props.min, props.value))}
          disabled={props.disabled}
          aria-label={props.label}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) props.onChange(v);
          }}
        />
        <NumberField
          id={id}
          value={props.value}
          onChange={props.onChange}
          min={props.min}
          max={props.fieldMax ?? props.max}
          step={props.step}
          decimals={props.decimals}
          unit={props.unit}
          disabled={props.disabled}
        />
      </div>
      {props.hint && <div className="hint">{props.hint}</div>}
    </div>
  );
}

export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    />
  );
}

export function SwitchField(props: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div>
      <div className="field">
        <span className="label">{props.label}</span>
        <Switch checked={props.checked} onChange={props.onChange} label={props.label} disabled={props.disabled} />
      </div>
      {props.hint && <div className="hint" style={{ marginTop: 0 }}>{props.hint}</div>}
    </div>
  );
}

export function Segmented<T extends string>(props: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; tip?: string }[];
  wide?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  return (
    <div className={props.wide ? 'segmented wide' : 'segmented'} role="group" aria-label={props.ariaLabel}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={props.value === o.value}
          data-tip={o.tip}
          disabled={props.disabled}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A labelled checkbox (a real <input>, so it can be ticked from the keyboard and by label click). */
export function CheckField(props: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; hint?: ReactNode; disabled?: boolean; ariaLabel?: string }) {
  return (
    <div className="check-field">
      <label>
        <input type="checkbox" checked={props.checked} disabled={props.disabled} aria-label={props.ariaLabel} onChange={(e) => props.onChange(e.target.checked)} />
        <span>{props.label}</span>
      </label>
      {props.hint && <div className="hint">{props.hint}</div>}
    </div>
  );
}

/**
 * Single-line text field that commits when the user is done (Enter or leaving the field) and
 * abandons the edit on Escape, like NumberField. Empty text is never committed unless allowed.
 */
export function TextField(props: {
  value: string;
  onCommit: (v: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  allowEmpty?: boolean;
  autoFocus?: boolean;
  id?: string;
  maxLength?: number;
}) {
  const [text, setText] = useState(props.value);
  const editing = useRef(false);
  const abandon = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(props.value);
  }, [props.value]);
  const commit = () => {
    const clean = text.trim();
    if ((clean || props.allowEmpty) && clean !== props.value) props.onCommit(clean);
    else setText(props.value);
  };
  return (
    <input
      id={props.id}
      className="input"
      type="text"
      autoComplete="off"
      spellCheck={false}
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      maxLength={props.maxLength ?? 80}
      autoFocus={props.autoFocus}
      value={text}
      onFocus={(e) => e.target.select()}
      onChange={(e) => {
        editing.current = true;
        setText(e.target.value);
      }}
      onBlur={() => {
        if (abandon.current) setText(props.value);
        else if (editing.current) commit();
        abandon.current = false;
        editing.current = false;
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          commit();
          editing.current = false;
          (e.target as HTMLInputElement).blur();
        } else if (e.key === 'Escape') {
          abandon.current = true;
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

const openDialogs: object[] = [];

/** True while any `Dialog` is open (global shortcuts stand down). */
export function anyDialogOpen(): boolean {
  return openDialogs.length > 0;
}

/**
 * Modal dialog shell: scrim, title bar with a close button, scrolling body, optional footer.
 * Escape and a press on the scrim close it (unless `onClose` is omitted: a dialog the user has
 * to answer).
 */
export function Dialog(props: { title: string; onClose?: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; headActions?: ReactNode; busy?: boolean }) {
  const { onClose, busy } = props;
  const latest = useRef({ onClose, busy });
  latest.current = { onClose, busy };
  useEffect(() => {
    // Dialogs can stack (New project on top of Projects): Escape belongs to the topmost one only.
    const me = {};
    openDialogs.push(me);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || openDialogs[openDialogs.length - 1] !== me) return;
      e.stopPropagation(); // not a "deselect" for the workbench underneath
      if (!latest.current.busy) latest.current.onClose?.();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      const i = openDialogs.indexOf(me);
      if (i >= 0) openDialogs.splice(i, 1);
    };
  }, []);
  return (
    <div className="scrim" onPointerDown={(e) => e.target === e.currentTarget && !busy && onClose?.()}>
      <div className={props.wide ? 'dialog wide' : 'dialog'} role="dialog" aria-modal="true" aria-label={props.title}>
        <div className="dialog-head">
          <h2>{props.title}</h2>
          {props.headActions}
          {onClose && <IconButton icon="x" tip="Close" tipSide="left" onClick={onClose} disabled={busy} />}
        </div>
        {props.children}
        {props.footer && <div className="dialog-foot">{props.footer}</div>}
      </div>
    </div>
  );
}

export function Section(props: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <h3 className="section-title">{props.title}</h3>
        {props.actions}
      </div>
      {props.children}
    </section>
  );
}

export function Note(props: { kind?: 'info' | 'warn' | 'error' | 'ok'; children: ReactNode }) {
  const kind = props.kind ?? 'info';
  const icon = kind === 'ok' ? 'check' : kind === 'info' ? 'info' : 'alert';
  return (
    <div className={`note ${kind}`}>
      <Icon name={icon} />
      <div>{props.children}</div>
    </div>
  );
}

/** A destructive icon button that asks once more before acting (no native confirm dialogs). */
export function ConfirmIconButton(props: { icon: string; tip: string; confirmTip: string; onConfirm: () => void; small?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 2600);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <IconButton
      icon={armed ? 'check' : props.icon}
      tip={armed ? props.confirmTip : props.tip}
      tipSide="left"
      small={props.small}
      danger={armed}
      onClick={() => {
        if (armed) {
          setArmed(false);
          props.onConfirm();
        } else setArmed(true);
      }}
    />
  );
}
