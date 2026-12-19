import type { SVGProps } from "react";

type P = SVGProps<SVGSVGElement>;
const base = { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export const Logo = (p: P) => (
  <svg {...base} width={16} height={16} {...p}>
    <path d="M1.5 12.5V4l3.5 5 3-6 3 7 3.5-6.5v9" />
  </svg>
);
export const Grip = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    {[4, 8, 12].flatMap((y) => [6, 10].map((x) => <circle key={`${x}${y}`} cx={x} cy={y} r={1.1} />))}
  </svg>
);
export const Minus = (p: P) => (
  <svg {...base} {...p}>
    <path d="M3.5 11.5h9" />
  </svg>
);
export const Square = (p: P) => (
  <svg {...base} {...p}>
    <rect x="3.5" y="3.5" width="9" height="9" rx="1" />
  </svg>
);
export const Preset = (p: P) => (
  <svg {...base} {...p}>
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
    <path d="M2 6h12M6 6v7.5" />
  </svg>
);
export const Reposition = (p: P) => (
  <svg {...base} {...p}>
    <path d="M2.5 2.5h11M8 5v8.5M5.5 7.5 8 5l2.5 2.5" />
  </svg>
);
export const Pin = (p: P) => (
  <svg {...base} {...p}>
    <path d="M9.5 2.5 13.5 6.5 11 7.5 8.5 10l-.5 3-5-5 3-.5L8.5 5z" />
    <path d="M5.5 10.5 2.5 13.5" />
  </svg>
);
export const RecordDot = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    <circle cx="8" cy="8" r="4.2" />
  </svg>
);
export const PauseBars = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    <rect x="4" y="3" width="2.6" height="10" rx="0.6" />
    <rect x="9.4" y="3" width="2.6" height="10" rx="0.6" />
  </svg>
);
export const Play = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    <path d="M4.5 2.8v10.4L13 8z" />
  </svg>
);
export const Gear = (p: P) => (
  <svg {...base} {...p}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3" />
  </svg>
);
export const Menu = (p: P) => (
  <svg {...base} {...p}>
    <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
  </svg>
);
export const Caret = (p: P) => (
  <svg {...base} width={9} height={9} strokeWidth={0} fill="currentColor" {...p}>
    <path d="M3 5.5h10L8 11z" />
  </svg>
);
export const Close = (p: P) => (
  <svg {...base} {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);
export const Mic = (p: P) => (
  <svg {...base} {...p}>
    <rect x="5.8" y="1.8" width="4.4" height="8" rx="2.2" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.2" />
  </svg>
);
export const Trash = (p: P) => (
  <svg {...base} {...p}>
    <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9" />
  </svg>
);
export const Folder = (p: P) => (
  <svg {...base} {...p}>
    <path d="M2 4.5V12a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H8L6.5 3.5H3a1 1 0 0 0-1 1z" />
  </svg>
);
export const Bolt = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" />
  </svg>
);
export const Stop = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    <rect x="3.5" y="3.5" width="9" height="9" rx="1" />
  </svg>
);
export const Eject = (p: P) => (
  <svg {...base} strokeWidth={0} fill="currentColor" {...p}>
    <path d="M8 3 13 9H3z" />
    <rect x="3" y="10.6" width="10" height="2.2" rx="0.5" />
  </svg>
);
/** Panel header: pop out into a floating window. */
export const PopOut = (p: P) => (
  <svg {...base} {...p}>
    <path d="M9.5 2.5h4v4M13.5 2.5 8 8M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3" />
  </svg>
);
/** Panel header: dock a floating window back into the layout. */
export const DockIn = (p: P) => (
  <svg {...base} {...p}>
    <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
    <path d="M9.5 6.5v3h-3M13 3 9.5 9.5" />
  </svg>
);
export const Maximize = (p: P) => (
  <svg {...base} {...p}>
    <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5l-4.5 4.5M2.5 13.5 7 9" />
  </svg>
);
export const Restore = (p: P) => (
  <svg {...base} {...p}>
    <path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5l4-4M6.5 9.5l-4 4" />
  </svg>
);
