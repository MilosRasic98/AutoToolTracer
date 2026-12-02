/** Inline SVG icons (16 px grid, stroke = currentColor). No external assets. */
import type { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  hand: (
    <>
      <path d="M5.5 8V3.5a1 1 0 0 1 2 0V7m0-.5V2.6a1 1 0 0 1 2 0V7m0-.4V3.4a1 1 0 0 1 2 0V8" />
      <path d="M11.5 8V5.6a1 1 0 0 1 2 0V10c0 2.5-1.8 4.5-4.4 4.5-2 0-3-.7-4-2.2L3 9.2a1 1 0 0 1 1.6-1.1L5.5 9" />
    </>
  ),
  coin: (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <circle cx="8" cy="8" r="2.4" />
    </>
  ),
  target: (
    <>
      <circle cx="8" cy="8" r="4.5" />
      <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3" />
    </>
  ),
  brushAdd: (
    <>
      <path d="M9.8 2.2 13.8 6.2 7.6 12.4 3.6 8.4z" />
      <path d="M3.6 8.4 2 14l5.6-1.6" />
      <path d="M12.5 10.5v4M10.5 12.5h4" />
    </>
  ),
  brushErase: (
    <>
      <path d="M9.8 2.2 13.8 6.2 7.6 12.4 3.6 8.4z" />
      <path d="M3.6 8.4 2 14l5.6-1.6" />
      <path d="M10.5 12.5h4" />
    </>
  ),
  ruler: (
    <>
      <path d="M2 11 11 2l3 3-9 9z" />
      <path d="m5 8 1.5 1.5M7 6l1.5 1.5M9 4l1.5 1.5" />
    </>
  ),
  undo: (
    <>
      <path d="M3 6.5h6.5a3.5 3.5 0 0 1 0 7H6" />
      <path d="M5.5 4 3 6.5 5.5 9" />
    </>
  ),
  redo: (
    <>
      <path d="M13 6.5H6.5a3.5 3.5 0 0 0 0 7H10" />
      <path d="M10.5 4 13 6.5 10.5 9" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  x: <path d="m4 4 8 8M12 4l-8 8" />,
  check: <path d="m3.5 8.5 3 3 6-7" />,
  trash: (
    <>
      <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
    </>
  ),
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </>
  ),
  rotate: (
    <>
      <path d="M13 8a5 5 0 1 1-1.6-3.7" />
      <path d="M13.2 2.2v2.6h-2.6" />
    </>
  ),
  flip: (
    <>
      <path d="M8 2v12" strokeDasharray="1.6 1.6" />
      <path d="M6 4.5 2.5 11.5H6zM10 4.5l3.5 7H10z" />
    </>
  ),
  align: (
    <>
      <path d="M2.5 13.5h11" />
      <rect x="4" y="7" width="8" height="4" rx="1" />
      <path d="M8 2.5v2.5M6.5 3.8 8 2.5l1.5 1.3" />
    </>
  ),
  grid: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M8 2.5v11M2.5 8h11" />
    </>
  ),
  fit: (
    <>
      <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
      <rect x="5.5" y="5.5" width="5" height="5" rx="0.8" />
    </>
  ),
  arrange: (
    <>
      <rect x="2.5" y="2.5" width="6" height="4" rx="1" />
      <rect x="2.5" y="9.5" width="11" height="4" rx="1" />
      <rect x="10.5" y="2.5" width="3" height="4" rx="1" />
    </>
  ),
  magnet: (
    <>
      <path d="M3.5 3v5a4.5 4.5 0 0 0 9 0V3h-3v5a1.5 1.5 0 0 1-3 0V3z" />
      <path d="M3.5 5.5h3M9.5 5.5h3" />
    </>
  ),
  cube: (
    <>
      <path d="M8 1.8 13.5 5v6L8 14.2 2.5 11V5z" />
      <path d="M2.5 5 8 8.2 13.5 5M8 8.2v6" />
    </>
  ),
  square: <rect x="3" y="3" width="10" height="10" rx="1.5" />,
  split: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M8 3v10" />
    </>
  ),
  eye: (
    <>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  layers: (
    <>
      <path d="m8 2 6 3-6 3-6-3z" />
      <path d="m2 8 6 3 6-3M2 11l6 3 6-3" />
    </>
  ),
  explode: (
    <>
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
      <path d="M10 6l3-3M13 5V3h-2M6 10l-3 3M3 11v2h2" />
    </>
  ),
  download: (
    <>
      <path d="M8 2.5v8M4.8 7.5 8 10.7l3.2-3.2" />
      <path d="M2.5 13.5h11" />
    </>
  ),
  folder: <path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />,
  save: (
    <>
      <path d="M3 2.5h8l2.5 2.5v8a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z" />
      <path d="M5 2.5v3.5h5V2.5M5 13.5V9.5h6v4" />
    </>
  ),
  file: (
    <>
      <path d="M4 2h5l3.5 3.5V14H4z" />
      <path d="M9 2v3.5h3.5" />
    </>
  ),
  help: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.3 6.3a1.8 1.8 0 1 1 2.6 1.6c-.6.3-.9.7-.9 1.4" />
      <path d="M8 11.4v.2" />
    </>
  ),
  alert: (
    <>
      <path d="M8 2 14.5 13.5h-13z" />
      <path d="M8 6.5v3.2M8 11.6v.2" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.2v4M8 4.8v.2" />
    </>
  ),
  photo: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <circle cx="5.8" cy="6.5" r="1.2" />
      <path d="m2.5 12 3.5-3.5 2.5 2.5 2-2 3 3" />
    </>
  ),
  bench: (
    <>
      <rect x="2" y="2" width="12" height="12" rx="2" />
      <path d="M5 6.5h4.5a1.5 1.5 0 0 1 0 3H5z" />
      <circle cx="11.5" cy="11" r="0.6" />
    </>
  ),
  slot: <rect x="2" y="5.5" width="12" height="5" rx="2.5" />,
  circle: <circle cx="8" cy="8" r="5" />,
  wand: (
    <>
      <path d="m3 13 7-7M11.5 2.5v2M11.5 7.5v2M9 5h2M13 5h1.5" />
    </>
  ),
  reset: (
    <>
      <path d="M3 8a5 5 0 1 0 1.6-3.7" />
      <path d="M2.8 2.2v2.6h2.6" />
    </>
  ),
  more: (
    <>
      <circle cx="3.5" cy="8" r="0.9" />
      <circle cx="8" cy="8" r="0.9" />
      <circle cx="12.5" cy="8" r="0.9" />
    </>
  ),
  nodes: (
    <>
      <path d="M3.5 12 6 4.5l6.5 2-2.5 6z" />
      <circle cx="3.5" cy="12" r="1.2" />
      <circle cx="6" cy="4.5" r="1.2" />
      <circle cx="12.5" cy="6.5" r="1.2" />
      <circle cx="10" cy="12.5" r="1.2" />
    </>
  ),
  top: (
    <>
      <rect x="3" y="3" width="10" height="10" rx="1" />
      <path d="M8 5.5v5M5.5 8h5" />
    </>
  ),
  tray: (
    <>
      <path d="M2 9.5h3.5l1 1.5h3l1-1.5H14V13H2z" />
      <path d="M8 2.5v5M5.8 5.5 8 7.7l2.2-2.2" />
    </>
  ),
  gear: (
    <>
      <circle cx="8" cy="8" r="2.1" />
      <path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M12.4 3.6l-1.2 1.2M4.8 11.2l-1.2 1.2" />
    </>
  ),
  swap: (
    <>
      <path d="M3 5.5h9.5M10 3l2.5 2.5L10 8" />
      <path d="M13 10.5H3.5M6 8l-2.5 2.5L6 13" />
    </>
  ),
  vault: (
    <>
      <rect x="2" y="3" width="12" height="3.2" rx="1" />
      <path d="M3 6.2V12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6.2" />
      <path d="M6.3 9h3.4" />
    </>
  ),
  pencil: (
    <>
      <path d="M3 13l.6-2.9L10.9 2.8a1.2 1.2 0 0 1 1.7 0l.6.6a1.2 1.2 0 0 1 0 1.7L5.9 12.4z" />
      <path d="M9.8 3.9l2.3 2.3" />
    </>
  ),
  upload: (
    <>
      <path d="M8 10.5v-8M4.8 5.5 8 2.3l3.2 3.2" />
      <path d="M2.5 13.5h11" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.2" />
      <path d="m10.2 10.2 3.3 3.3" />
    </>
  ),
  tag: (
    <>
      <path d="M2.5 2.5h5l6 6-5 5-6-6z" />
      <circle cx="5.4" cy="5.4" r="0.9" />
    </>
  ),
  verified: (
    <>
      <path d="M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6z" />
      <path d="m5.7 8 1.7 1.7 3-3.4" />
    </>
  ),
  drawer: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M2 8h12M6.5 5.5h3M6.5 10.5h3" />
    </>
  ),
  holder: (
    <>
      <rect x="2.5" y="4" width="11" height="8" rx="1.5" />
      <path d="M5 7h4.2a1.2 1.2 0 0 1 0 2.4H5z" />
    </>
  ),
  minus: <path d="M3.5 8h9" />,
  chevronRight: <path d="m6 3.5 4.5 4.5L6 12.5" />,
  chevronLeft: <path d="M10 3.5 5.5 8l4.5 4.5" />,
  link: (
    <>
      <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.6.6" />
      <path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.6-.6" />
    </>
  ),
  unlink: (
    <>
      <path d="M9.6 6.4 11 5a2.1 2.1 0 0 1 3 3l-1.4 1.4" />
      <path d="M6.4 9.6 5 11a2.1 2.1 0 0 1-3-3l1.4-1.4" />
      <path d="M5.5 2.5v1.7M2.5 5.5h1.7M10.5 13.5v-1.7M13.5 10.5h-1.7" />
    </>
  ),
  holes: (
    <>
      <rect x="1.8" y="3.2" width="12.4" height="9.6" rx="1.6" />
      <circle cx="5" cy="6.3" r="1" />
      <circle cx="8" cy="6.3" r="1" />
      <circle cx="11" cy="6.3" r="1" />
      <circle cx="5" cy="9.7" r="1" />
      <circle cx="8" cy="9.7" r="1" />
      <circle cx="11" cy="9.7" r="1" />
    </>
  ),
  slots: (
    <>
      <rect x="1.8" y="3.2" width="12.4" height="9.6" rx="1.6" />
      <path d="M4.2 6h7.6M4.2 8h7.6M4.2 10h7.6" />
    </>
  ),
  trayBox: (
    <>
      <rect x="1.8" y="3.2" width="12.4" height="9.6" rx="1.6" />
      <rect x="4" y="5.4" width="8" height="5.2" rx="1.2" />
    </>
  ),
  binGrid: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.6" />
      <path d="M8 2.5v11M2 8h12" />
    </>
  ),
  emptyArea: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.6" strokeDasharray="2.2 1.8" />
      <path d="m5.5 10.5 5-5" />
    </>
  ),
};

export type IconName = keyof typeof P;

export function Icon({ name, className }: { name: string; className?: string }) {
  return (
    <svg className={className ? `icon ${className}` : 'icon'} viewBox="0 0 16 16" aria-hidden="true">
      {P[name] ?? null}
    </svg>
  );
}
