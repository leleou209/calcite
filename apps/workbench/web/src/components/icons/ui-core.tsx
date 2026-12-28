/**
 * Core UI action icon definitions (playback, navigation & generic actions).
 * Split from ui.tsx for AG-06 maintainability (<= 800 lines per module).
 */
import type { ReactNode } from "react";

export const UI_CORE_ICON_DEFS = {
  /* ── 播放与控制 ───────────────────────────────────────────── */
  play: <path d="M8 5.2 19 12 8 18.8Z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" />,
  pause: (
    <>
      <rect x="7.4" y="5" width="3.4" height="14" rx="1.2" fill="currentColor" stroke="none" />
      <rect x="13.2" y="5" width="3.4" height="14" rx="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  stop: <rect x="6.4" y="6.4" width="11.2" height="11.2" rx="2.2" fill="currentColor" stroke="none" />,
  record: <circle cx="12" cy="12" r="5" fill="currentColor" stroke="none" />,
  "step-back": (
    <>
      <path d="M6 5v14" />
      <path d="M18.5 5.4 9.4 12l9.1 6.6Z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" />
    </>
  ),
  "step-forward": (
    <>
      <path d="M18 5v14" />
      <path d="M5.5 5.4 14.6 12l-9.1 6.6Z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" />
    </>
  ),

  /* ── 通用动作 ─────────────────────────────────────────────── */
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m5 12.2 4.4 4.4L19 7" />,
  "check-circle": (
    <>
      <circle cx="12" cy="12" r="8.7" />
      <path d="m8.2 12.2 2.6 2.6 5.2-5.6" />
    </>
  ),
  "x-circle": (
    <>
      <circle cx="12" cy="12" r="8.7" />
      <path d="m9 9 6 6M15 9l-6 6" />
    </>
  ),
  alert: (
    <>
      <path d="M12 3.6 22 20.5H2L12 3.6Z" />
      <path d="M12 9.2v4.5" />
      <circle cx="12" cy="17.1" r=".9" fill="currentColor" stroke="none" />
    </>
  ),
  "alert-circle": (
    <>
      <circle cx="12" cy="12" r="8.7" />
      <path d="M12 7.4v5.4" />
      <circle cx="12" cy="16.4" r=".9" fill="currentColor" stroke="none" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.7" />
      <path d="M12 11.2v5.4" />
      <circle cx="12" cy="7.7" r=".9" fill="currentColor" stroke="none" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="8.7" />
      <path d="M9.5 9.3a2.6 2.6 0 0 1 5.1.7c0 1.7-2.6 2.1-2.6 3.7" />
      <circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none" />
    </>
  ),
  "chevron-up": <path d="m6 15 6-6 6 6" />,
  "chevron-down": <path d="m6 9 6 6 6-6" />,
  "chevron-left": <path d="m15 6-6 6 6 6" />,
  "chevron-right": <path d="m9 6 6 6-6 6" />,
  "chevrons-down": <path d="m7 6 5 5 5-5M7 13l5 5 5-5" />,
  "more-horizontal": (
    <>
      <circle cx="5.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </>
  ),
  "more-vertical": (
    <>
      <circle cx="12" cy="5.5" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="18.5" r="1.25" fill="currentColor" stroke="none" />
    </>
  ),
  grip: (
    <>
      {[8, 12, 16].map((y) => (
        <g key={y}>
          <circle cx="8" cy={y} r="1.05" fill="currentColor" stroke="none" />
          <circle cx="12" cy={y} r="1.05" fill="currentColor" stroke="none" />
          <circle cx="16" cy={y} r="1.05" fill="currentColor" stroke="none" />
        </g>
      ))}
    </>
  ),
  search: (
    <>
      <circle cx="10.6" cy="10.6" r="6.4" />
      <path d="m15.4 15.4 5 5" />
    </>
  ),
  filter: <path d="M3.6 5h16.8l-6.6 7.5v5.6l-3.6 2.2v-7.8L3.6 5Z" />,
  settings: (
    <>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h16M4 12h16M4 17h16" />
      <circle cx="9" cy="7" r="1.9" fill="currentColor" stroke="none" />
      <circle cx="15" cy="12" r="1.9" fill="currentColor" stroke="none" />
      <circle cx="8" cy="17" r="1.9" fill="currentColor" stroke="none" />
    </>
  ),
  refresh: (
    <>
      <path d="M20.4 8.2A8.7 8.7 0 0 0 5.1 9.4M3.6 15.8a8.7 8.7 0 0 0 15.3-1.2" />
      <path d="M20.5 3.8v4.6h-4.6M3.5 20.2v-4.6h4.6" />
    </>
  ),
  "rotate-ccw": (
    <>
      <path d="M3.6 3.8v5.1h5.1" />
      <path d="M4.4 8.9a8.2 8.2 0 1 1-1.3 4.4" />
    </>
  ),
  undo: (
    <>
      <path d="M4 9h10.5a5 5 0 0 1 0 10H9" />
      <path d="m8 5-4 4 4 4" />
    </>
  ),
  redo: (
    <>
      <path d="M20 9H9.5a5 5 0 0 0 0 10H15" />
      <path d="m16 5 4 4-4 4" />
    </>
  ),
  save: (
    <>
      <path d="M5 3h11l3 3v15H5V3Z" />
      <path d="M8 3v5h7V3M8 21v-6h8v6" />
    </>
  ),
  download: (
    <>
      <path d="M12 3.5v11.7M7.4 11l4.6 4.7 4.6-4.7" />
      <path d="M4 20.5h16" />
    </>
  ),
  upload: (
    <>
      <path d="M12 20.5V8.8M7.4 13 12 8.3l4.6 4.7" />
      <path d="M4 3.5h16" />
    </>
  ),
  share: (
    <>
      <circle cx="6" cy="12" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="18" cy="18" r="2.5" />
      <path d="m8.2 10.8 7.6-3.6M8.2 13.2l7.6 3.6" />
    </>
  ),
  link: (
    <>
      <path d="M10 13.4a5 5 0 0 0 7.4.5l2.6-2.6a5 5 0 0 0-7-7L11.5 5.8" />
      <path d="M14 10.6a5 5 0 0 0-7.4-.5L4 12.7a5 5 0 0 0 7 7l1.5-1.5" />
    </>
  ),
  unlink: (
    <>
      <path d="M9 15 7.6 16.4a4.3 4.3 0 0 1-6.1-6.1L3 8.8M15 9l1.4-1.4a4.3 4.3 0 0 1 6.1 6.1L21 15.2" />
      <path d="M4 4 2.5 2.5M20 20l1.5 1.5M4 20l-1.5 1.5M20 4l1.5-1.5" />
    </>
  ),
  "external-link": (
    <>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" />
    </>
  ),
  copy: (
    <>
      <rect x="8.8" y="8.8" width="11.2" height="11.2" rx="2.2" />
      <path d="M15 8.8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.8" />
    </>
  ),
  clipboard: (
    <>
      <rect x="6.5" y="4.5" width="11" height="16" rx="2.2" />
      <rect x="9" y="2.7" width="6" height="3.6" rx="1.4" />
      <path d="M9.5 11h5M9.5 14.5h5M9.5 18h3" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 6.5h15M9.2 6.5V4.6a1.6 1.6 0 0 1 1.6-1.6h2.4a1.6 1.6 0 0 1 1.6 1.6v1.9" />
      <path d="M6.8 6.5 7.8 20a1.7 1.7 0 0 0 1.7 1.6h5a1.7 1.7 0 0 0 1.7-1.6l1-13.5" />
      <path d="M10.2 10.4v7M13.8 10.4v7" />
    </>
  ),
  edit: (
    <>
      <path d="M4 20h4.2L20 8.2a2.1 2.1 0 0 0-3-3L5.2 17 4 20Z" />
      <path d="m14.8 6.4 3 3" />
    </>
  ),
  eye: (
    <>
      <path d="M2.6 12S6 5.7 12 5.7 21.4 12 21.4 12 18 18.3 12 18.3 2.6 12 2.6 12Z" />
      <circle cx="12" cy="12" r="3.1" />
    </>
  ),
  "eye-off": (
    <>
      <path d="M3 3.5 21 20.5" />
      <path d="M10.3 6c.55-.13 1.12-.2 1.7-.2 6 0 9.4 6.2 9.4 6.2a17.6 17.6 0 0 1-3.3 3.9M6.2 7.7A17.4 17.4 0 0 0 2.6 12S6 18.2 12 18.2a9 9 0 0 0 3.6-.7" />
      <path d="M9.7 9.9a3.2 3.2 0 0 0 4.4 4.4" />
    </>
  ),
  lock: (
    <>
      <rect x="4.8" y="10.2" width="14.4" height="10.6" rx="2.3" />
      <path d="M8.2 10.2V7.5a3.8 3.8 0 0 1 7.6 0v2.7" />
      <circle cx="12" cy="15.4" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  unlock: (
    <>
      <rect x="4.8" y="10.2" width="14.4" height="10.6" rx="2.3" />
      <path d="M8.2 10.2V7.5a3.8 3.8 0 0 1 7.1-2.1" />
      <circle cx="12" cy="15.4" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 20 6v5.4c0 4.6-3.2 8-8 9.6-4.8-1.6-8-5-8-9.6V6Z" />
      <path d="m8.6 12.2 2.2 2.2 4.6-5" />
    </>
  ),
  "shield-check": (
    <>
      <path d="M12 3 20 6v5.4c0 4.6-3.2 8-8 9.6-4.8-1.6-8-5-8-9.6V6Z" />
      <path d="m8.4 11.9 2.4 2.4 4.8-5.1" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="8" r="4.2" />
      <path d="m11 11 9 9M16.8 16.8l2.1-2.1M14.2 14.2l2.1-2.1" />
    </>
  ),
  pin: (
    <>
      <path d="m9 4 6 0 1 5 3 2v2H5v-2l3-2Z" />
      <path d="M12 13v7" />
    </>
  ),
  star: <path d="m12 3.3 2.75 5.57 6.15.9-4.45 4.33 1.05 6.12L12 17.33l-5.5 2.89 1.05-6.12L3.1 9.77l6.15-.9L12 3.3Z" />,
  heart: (
    <path d="M12 20.4S3.6 15.3 3.6 9.4A4.7 4.7 0 0 1 12 6a4.7 4.7 0 0 1 8.4 3.4c0 5.9-8.4 11-8.4 11Z" />
  ),
  bookmark: <path d="M6 3.2h12V21l-6-4-6 4V3.2Z" />,
  flag: (
    <>
      <path d="M5 21.2V3.4" />
      <path d="M5 4h11.2l-1.7 4.2 1.7 4.2H5" />
    </>
  ),
  tag: (
    <>
      <path d="M3.4 12.6 11 5h8.6v8.6L12 21.2a2 2 0 0 1-2.8 0l-5.8-5.8a2 2 0 0 1 0-2.8Z" />
      <circle cx="16.2" cy="7.8" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.7" />
      <path d="M12 7.2v5.3l3.2 1.9" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="15.2" rx="2.2" />
      <path d="M8 3v4M16 3v4M3.5 10.2h17" />
    </>
  ),
  timer: (
    <>
      <circle cx="12" cy="13.4" r="7.4" />
      <path d="M12 9.6v4l2.4 1.4M9 2.6h6M18.3 6.3l1.5 1.5" />
    </>
  ),
  zap: <path d="M13 2.2 4.8 13.5h6L10.4 21.8 19.2 10.5h-6L13 2.2Z" />,
  sparkles: (
    <>
      <path d="M11.4 3.6 13 8l4.4 1.5L13 11l-1.6 4.4L9.8 11 5.4 9.5 9.8 8l1.6-4.4Z" />
      <path d="M18.6 13.6l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8.8-2.1Z" />
      <path d="M5.2 15.4l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6Z" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4.1" />
      <path d="M12 2.4v2.1M12 19.5v2.1M2.4 12h2.1M19.5 12h2.1M4.6 4.6 6 6M18 18l1.4 1.4M19.4 4.6 18 6M6 18l-1.4 1.4" />
    </>
  ),
  moon: <path d="M20.5 14.4A8.6 8.6 0 0 1 9.6 3.5a8.6 8.6 0 1 0 10.9 10.9Z" />,
  maximize: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  minimize: <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />,
  move: <path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3" />,
  hand: (
    <path d="M8.2 11.2V5.6a1.8 1.8 0 0 1 3.6 0v4.7-6.2a1.8 1.8 0 0 1 3.6 0v6.4-4.9a1.8 1.8 0 0 1 3.6 0v8.2c0 4-2.8 6.6-6.4 6.6-3.4 0-5.2-1.8-6.6-4.4L3.7 13a1.8 1.8 0 0 1 3-2l1.5 2.2" />
  ),
  cursor: <path d="M5 3.4 19.4 11l-6.1 1.2-2.1 5.8L5 3.4Z" />,
  focus: (
    <>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
      <circle cx="12" cy="12" r="2.4" />
    </>
  ),
  "zoom-in": (
    <>
      <circle cx="10.6" cy="10.6" r="6.4" />
      <path d="m15.4 15.4 5 5M8.2 10.6h4.8M10.6 8.2v4.8" />
    </>
  ),
  "zoom-out": (
    <>
      <circle cx="10.6" cy="10.6" r="6.4" />
      <path d="m15.4 15.4 5 5M8.2 10.6h4.8" />
    </>
  ),
  dice: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="4" />
      <circle cx="8.6" cy="8.6" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15.4" cy="8.6" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8.6" cy="15.4" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15.4" cy="15.4" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  history: (
    <>
      <path d="M3.6 4.2v5h5" />
      <path d="M4.4 9.3a8.4 8.4 0 1 1-.8 5.6" />
      <path d="M12 8v4.3l2.8 1.7" />
    </>
  ),
  power: (
    <>
      <path d="M12 3.2v8.2" />
      <path d="M7 5.8a8 8 0 1 0 10 0" />
    </>
  ),
  command: <path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" />,
  keyboard: (
    <>
      <rect x="2.8" y="6" width="18.4" height="12" rx="2.4" />
      <path d="M6 9.4h.01M9.2 9.4h.01M12.4 9.4h.01M15.6 9.4h.01M18.4 9.4h.01M6 12.4h.01M9.2 12.4h.01M12.4 12.4h.01M15.6 12.4h.01M18.4 12.4h.01M7.4 15.4h9.2" />
    </>
  ),
  asterisk: <path d="M12 4v16M4.8 7.8l14.4 8.4M19.2 7.8 4.8 16.2" />,
  hexagon: <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" />,
  diamond: <path d="M12 2.8 21.2 12 12 21.2 2.8 12Z" />,
  triangle: <path d="M12 3.6 21.2 20.4H2.8Z" />,
  circle: <circle cx="12" cy="12" r="8.8" />,
  square: <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />,
  target: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <circle cx="12" cy="12" r="4.8" />
      <circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  crosshair: (
    <>
      <circle cx="12" cy="12" r="7.4" />
      <path d="M12 2.4v4M12 17.6v4M2.4 12h4M17.6 12h4" />
    </>
  ),
  compass: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="m15.6 8.4-2.2 5-5 2.2 2.2-5 5-2.2Z" />
    </>
  ),
  map: (
    <>
      <path d="M9 4 3.4 6v14L9 18l6 2 5.6-2V4L15 6 9 4Z" />
      <path d="M9 4v14M15 6v14" />
    </>
  ),
  route: (
    <>
      <circle cx="5.5" cy="18.5" r="2.2" />
      <circle cx="18.5" cy="5.5" r="2.2" />
      <path d="M7.7 18.5h5.1a4.2 4.2 0 0 0 0-8.4H9.6a3.6 3.6 0 0 1 0-7.2h6.7" />
    </>
  ),
  scale: (
    <>
      <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
      <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
      <path d="M7 21h10M12 3v18M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
    </>
  ),
  award: (
    <>
      <circle cx="12" cy="9" r="5.5" />
      <path d="m8.7 13.5-1.4 7.1L12 18l4.7 2.6-1.4-7.1" />
    </>
  ),
  "badge-check": (
    <>
      <path d="M12 2.8 14.6 4l2.9-.3 1.2 2.7 2.5 1.5-.4 2.9 1.4 2.6-1.9 2.2-.3 2.9-2.9.6-2 2.1-2.7-.8-2.7.8-2-2.1-2.9-.6-.3-2.9L2.6 12l1.4-2.6-.4-2.9 2.5-1.5 1.2-2.7 2.9.3L12 2.8Z" />
      <path d="m8.6 12.1 2.3 2.3 4.7-5" />
    </>
  ),
  trophy: (
    <>
      <path d="M7 4h10v5a5 5 0 0 1-10 0V4Z" />
      <path d="M7 5H4.2v2.2A3.8 3.8 0 0 0 8 11M17 5h2.8v2.2A3.8 3.8 0 0 1 16 11M12 14v3.2M8.5 21h7M10 17.2h4" />
    </>
  ),

} as const satisfies Record<string, ReactNode>;
