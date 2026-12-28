/**
 * Domain UI icon definitions (files, media, system, network & workflow).
 * Split from ui.tsx for AG-06 maintainability (<= 800 lines per module).
 */
import type { ReactNode } from "react";

export const UI_DOMAIN_ICON_DEFS = {
  /* ── 文件与媒体 ───────────────────────────────────────────── */
  folder: <path d="M3 6.2a2.2 2.2 0 0 1 2.2-2.2h4.6l2.2 2.4h6.8A2.2 2.2 0 0 1 21 8.6v9.2a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8V6.2Z" />,
  "folder-open": (
    <>
      <path d="M3 8h18l-2.6 10.4H3V8Z" />
      <path d="M3 8V6.2A2.2 2.2 0 0 1 5.2 4h4.6l2.2 2.4h6.8A2.2 2.2 0 0 1 21 8.6" />
    </>
  ),
  "folder-plus": (
    <>
      <path d="M3 6.2a2.2 2.2 0 0 1 2.2-2.2h4.6l2.2 2.4h6.8A2.2 2.2 0 0 1 21 8.6v9.2a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8V6.2Z" />
      <path d="M12 10.6v6M9 13.6h6" />
    </>
  ),
  file: (
    <>
      <path d="M6 3h7l5 5v13H6V3Z" />
      <path d="M13 3v5h5" />
    </>
  ),
  "file-text": (
    <>
      <path d="M6 3h7l5 5v13H6V3Z" />
      <path d="M13 3v5h5M9 12h6M9 15.4h6M9 18.4h3.6" />
    </>
  ),
  "file-plus": (
    <>
      <path d="M6 3h7l5 5v13H6V3Z" />
      <path d="M13 3v5h5M12 11.4v6M9 14.4h6" />
    </>
  ),
  files: (
    <>
      <path d="M8 7h6.5L19 11.5V21H8V7Z" />
      <path d="M14.5 7v4.5H19M5 4h6l3 3v2" />
    </>
  ),
  paperclip: <path d="M20.2 11.4 11.6 20a5 5 0 0 1-7.1-7.1l8.9-8.9a3.4 3.4 0 0 1 4.8 4.8l-8.9 8.9a1.8 1.8 0 0 1-2.5-2.5l8.2-8.2" />,
  wrench: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" />,
  list: <path d="M8.4 6.4h11.2M8.4 12h11.2M8.4 17.6h11.2M4.4 6.4h.01M4.4 12h.01M4.4 17.6h.01" />,
  "list-tree": (
    <>
      <path d="M8.4 6.4h11.2M8.4 12h11.2M8.4 17.6h8.4" />
      <path d="M4.4 6.4h.01M4.4 12h.01M4.4 17.6h.01M7.2 6.4v11.2" />
    </>
  ),
  "clipboard-list": (
    <>
      <rect x="6.5" y="4.5" width="11" height="16" rx="2.2" />
      <rect x="9" y="2.7" width="6" height="3.6" rx="1.4" />
      <path d="M9.5 10.6h5M9.5 13.8h5M9.5 17h3" />
    </>
  ),
  book: (
    <>
      <path d="M4 4.4h5.2A2.8 2.8 0 0 1 12 7.2v13a2.8 2.8 0 0 0-2.8-2.8H4V4.4Z" />
      <path d="M20 4.4h-5.2A2.8 2.8 0 0 0 12 7.2v13a2.8 2.8 0 0 1 2.8-2.8H20V4.4Z" />
    </>
  ),
  "book-open": (
    <>
      <path d="M12 6.4C10.6 4.9 8.6 4 5.4 4H2.8v14.4h2.6c3.2 0 5.2.9 6.6 2.4 1.4-1.5 3.4-2.4 6.6-2.4h2.6V4h-2.6c-3.2 0-5.2.9-6.6 2.4Z" />
      <path d="M12 6.4v14.4" />
    </>
  ),
  "panel-left": (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.2" />
      <path d="M9 4v16" />
    </>
  ),
  "panel-right": (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.2" />
      <path d="M15 4v16" />
    </>
  ),
  "panel-bottom": (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.2" />
      <path d="M3 14h18" />
    </>
  ),
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.6" />
      <circle cx="8.6" cy="9.4" r="1.5" />
      <path d="m21 15.4-5-5-6.6 6.6M14 14l-2-2-5.4 5.4" />
    </>
  ),
  images: (
    <>
      <rect x="6.4" y="6.4" width="15" height="13.2" rx="2.2" />
      <path d="M6.4 15.4l3.8-3.8 4.2 4.2 2.4-2.4 4.6 4.6" />
      <path d="M3 17.4V5.2A2.2 2.2 0 0 1 5.2 3H17" />
    </>
  ),
  video: (
    <>
      <rect x="3" y="5" width="13.2" height="14" rx="2.4" />
      <path d="m16.2 10 4.8-2.8v9.6L16.2 14" />
    </>
  ),
  film: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.2" />
      <path d="M7 4v16M17 4v16M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4" />
    </>
  ),
  clapper: (
    <>
      <path d="M3 9.4h18v10.2H3V9.4Z" />
      <path d="m3.6 9.4 1.3-4.1 17.4-1.2-1.4 5.3" />
      <path d="m8.6 3.9 3.1 4.8M14.2 3.5l3.1 4.8" />
    </>
  ),
  music: (
    <>
      <path d="M9.4 18.4V5.2l10-1.8v12.8" />
      <circle cx="6.4" cy="18.4" r="3" />
      <circle cx="16.4" cy="16.2" r="3" />
    </>
  ),
  "audio-wave": <path d="M4 10.2v3.6M7.2 7.4v9.2M10.4 4.6v14.8M13.6 7.8v8.4M16.8 5.4v13.2M20 9.4v5.2" />,
  mic: (
    <>
      <rect x="9" y="2.8" width="6" height="11.4" rx="3" />
      <path d="M5.8 11.2a6.2 6.2 0 0 0 12.4 0M12 17.4v3.8M8.8 21.2h6.4" />
    </>
  ),
  headphones: (
    <>
      <path d="M4 14.2v-2a8 8 0 0 1 16 0v2" />
      <rect x="3.2" y="13.6" width="4.2" height="7" rx="2.1" />
      <rect x="16.6" y="13.6" width="4.2" height="7" rx="2.1" />
    </>
  ),
  camera: (
    <>
      <path d="M4 7.6h3.2l1.4-2.4h6.8l1.4 2.4H20a1.6 1.6 0 0 1 1.6 1.6v9.2a1.6 1.6 0 0 1-1.6 1.6H4a1.6 1.6 0 0 1-1.6-1.6V9.2A1.6 1.6 0 0 1 4 7.6Z" />
      <circle cx="12" cy="13.6" r="3.7" />
    </>
  ),
  palette: (
    <>
      <path d="M12 3a9 9 0 1 0 0 18c1.4 0 2.2-.9 2.2-2 0-1.3-1-1.8-1-2.8 0-.9.7-1.6 1.7-1.6H17a4 4 0 0 0 4-4C21 6.4 17 3 12 3Z" />
      <circle cx="7.6" cy="10" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="10.6" cy="6.9" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="15.2" cy="7.4" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="7.4" cy="14.6" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  brush: (
    <>
      <path d="M14.8 3.8 20.2 9.2 11 18.4l-5.4-5.4 9.2-9.2Z" />
      <path d="M7.2 15.6c-2.4.3-3.9 2-4.2 4.8 2.8-.3 4.5-1.8 4.8-4.2" />
    </>
  ),
  "pen-tool": (
    <>
      <path d="m12 2.8 5.6 5.6-2.2 7.3-3.4 3.4-3.4-3.4-2.2-7.3L12 2.8Z" />
      <circle cx="12" cy="11.4" r="2" />
      <path d="M12 21.2v-2" />
    </>
  ),
  crop: <path d="M6.4 2.8v14.8h14.8M2.8 6.4h14.8v14.8" />,
  "flip-horizontal": (
    <>
      <path d="M12 3v18" strokeDasharray="2 2.4" />
      <path d="M9 5.4 3.4 12 9 18.6V5.4ZM15 5.4 20.6 12 15 18.6V5.4Z" />
    </>
  ),
  "flip-vertical": (
    <>
      <path d="M3 12h18" strokeDasharray="2 2.4" />
      <path d="M5.4 9 12 3.4 18.6 9H5.4ZM5.4 15 12 20.6 18.6 15H5.4Z" />
    </>
  ),
  layers: (
    <>
      <path d="m12 3.2 9 4.8-9 4.8-9-4.8 9-4.8Z" />
      <path d="m3 12.2 9 4.8 9-4.8M3 16.2l9 4.8 9-4.8" />
    </>
  ),
  shapes: (
    <>
      <circle cx="7.4" cy="7.4" r="4.2" />
      <rect x="13.2" y="13.2" width="7.6" height="7.6" rx="1.6" />
      <path d="M17 3.2 21 10h-8l4-6.8Z" />
    </>
  ),
  grid: (
    <>
      <rect x="3.4" y="3.4" width="7.2" height="7.2" rx="1.4" />
      <rect x="13.4" y="3.4" width="7.2" height="7.2" rx="1.4" />
      <rect x="3.4" y="13.4" width="7.2" height="7.2" rx="1.4" />
      <rect x="13.4" y="13.4" width="7.2" height="7.2" rx="1.4" />
    </>
  ),
  layout: (
    <>
      <rect x="3.2" y="3.8" width="17.6" height="16.4" rx="2.2" />
      <path d="M9.4 3.8v16.4M9.4 12h11.4" />
    </>
  ),
  presentation: (
    <>
      <rect x="3" y="3.6" width="18" height="12.2" rx="2.2" />
      <path d="M12 15.8v3.6M8 21h8M7 12.2l3-3.2 2.4 2.2 4.2-4.4" />
    </>
  ),
  table: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9.2h18M9.4 9.2V20M14.8 9.2V20" />
    </>
  ),
  "chart-bar": (
    <>
      <path d="M3.4 3.4v17.2h17.2" />
      <path d="M7.2 17.4v-4.8M11.4 17.4V8.6M15.6 17.4v-7.2M19.4 17.4v-2.4" />
    </>
  ),
  "chart-line": (
    <>
      <path d="M3.4 3.4v17.2h17.2" />
      <path d="m6.4 15.4 3.8-4 3 2.6 5.6-7" />
    </>
  ),
  "chart-pie": (
    <>
      <path d="M12 3.2a8.8 8.8 0 1 0 8.8 8.8H12V3.2Z" />
      <path d="M15 3.6a8.8 8.8 0 0 1 5.4 5.4H15V3.6Z" />
    </>
  ),
  gauge: (
    <>
      <path d="M4 17.2a8.4 8.4 0 1 1 16 0" />
      <path d="m12 13.4 3.6-3.6" />
      <circle cx="12" cy="14" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  activity: <path d="M2.8 12h4l2.4-6.4 4.4 12.8 2.6-6.4h4.8" />,
  printer: (
    <>
      <path d="M7 8V3.2h10V8" />
      <rect x="3.4" y="8" width="17.2" height="9" rx="2" />
      <path d="M7 14h10v6.8H7V14Z" />
    </>
  ),
  scan: (
    <>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
      <path d="M3 12h18" />
    </>
  ),
  bug: (
    <>
      <rect x="7" y="7" width="10" height="12" rx="5" />
      <path d="M9 7 7 4M15 7l2-3M4 11h3M17 11h3M4 15h3M17 15h3M9 19l-1 2M15 19l1 2" />
    </>
  ),

  /* ── 系统与连接 ───────────────────────────────────────────── */
  globe: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <ellipse cx="12" cy="12" rx="4" ry="8.8" />
      <path d="M3.4 9.4h17.2M3.4 14.6h17.2" />
    </>
  ),
  browser: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.4" />
      <path d="M3 8.4h18" />
      <circle cx="6.2" cy="6.2" r=".65" fill="currentColor" stroke="none" />
      <circle cx="8.6" cy="6.2" r=".65" fill="currentColor" stroke="none" />
      <circle cx="11" cy="6.2" r=".65" fill="currentColor" stroke="none" />
    </>
  ),
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="12.4" rx="2.2" />
      <path d="M8.4 20h7.2M12 16.4V20" />
    </>
  ),
  smartphone: (
    <>
      <rect x="7" y="2.4" width="10" height="19.2" rx="2.6" />
      <path d="M10.4 5h3.2M11 18.6h2" />
    </>
  ),
  server: (
    <>
      <rect x="3.4" y="3.6" width="17.2" height="7" rx="1.8" />
      <rect x="3.4" y="13.4" width="17.2" height="7" rx="1.8" />
      <circle cx="7" cy="7.1" r=".9" fill="currentColor" stroke="none" />
      <circle cx="7" cy="16.9" r=".9" fill="currentColor" stroke="none" />
      <path d="M11 7.1h5.6M11 16.9h5.6" />
    </>
  ),
  database: (
    <>
      <ellipse cx="12" cy="5.5" rx="7" ry="2.5" />
      <path d="M5 5.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6M5 11.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6" />
    </>
  ),
  "hard-drive": (
    <>
      <rect x="3" y="12.6" width="18" height="7.4" rx="2.2" />
      <path d="M5.4 12.6 7.2 5h9.6l1.8 7.6M7 16.4h.01M10.4 16.4h6" />
    </>
  ),
  cpu: (
    <>
      <rect x="7" y="7" width="10" height="10" rx="2" />
      <rect x="10" y="10" width="4" height="4" rx="1" />
      <path d="M9.2 3.4v3.6M14.8 3.4v3.6M9.2 17v3.6M14.8 17v3.6M3.4 9.2H7M3.4 14.8H7M17 9.2h3.6M17 14.8h3.6" />
    </>
  ),
  network: (
    <>
      <rect x="9.4" y="9.4" width="5.2" height="5.2" rx="1.2" />
      <circle cx="4.2" cy="4.6" r="1.8" />
      <circle cx="19.8" cy="4.6" r="1.8" />
      <circle cx="4.2" cy="19.4" r="1.8" />
      <circle cx="19.8" cy="19.4" r="1.8" />
      <path d="m5.6 5.9 3.8 3.5M18.4 5.9l-3.8 3.5M5.6 18.1l3.8-3.5M18.4 18.1l-3.8-3.5" />
    </>
  ),
  wifi: (
    <>
      <path d="M3.4 9.2a13 13 0 0 1 17.2 0M6.4 12.6a8.7 8.7 0 0 1 11.2 0M9.4 16a4.2 4.2 0 0 1 5.2 0" />
      <circle cx="12" cy="19.2" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  cloud: <path d="M7.2 18.4h9.6a4 4 0 0 0 .6-8 5.6 5.6 0 0 0-10.8 1.4A3.6 3.6 0 0 0 7.2 18.4Z" />,
  "cloud-upload": (
    <>
      <path d="M7.2 18.4h9.6a4 4 0 0 0 .6-8 5.6 5.6 0 0 0-10.8 1.4A3.6 3.6 0 0 0 7.2 18.4Z" />
      <path d="M12 20.4v-6M9.4 16.6 12 14l2.6 2.6" />
    </>
  ),
  "cloud-download": (
    <>
      <path d="M7.2 18.4h9.6a4 4 0 0 0 .6-8 5.6 5.6 0 0 0-10.8 1.4A3.6 3.6 0 0 0 7.2 18.4Z" />
      <path d="M12 14v6.4M9.4 17.8l2.6 2.6 2.6-2.6" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.4" />
      <path d="m7.2 9 3.2 3-3.2 3M13 15.2h4" />
    </>
  ),
  code: <path d="m8 8.2-4 3.8 4 3.8M16 8.2l4 3.8-4 3.8M13.6 4.8l-3.2 14.4" />,
  braces: (
    <>
      <path d="M8.6 3.4H7.4a2.2 2.2 0 0 0-2.2 2.2v3.2A2.2 2.2 0 0 1 3 11v2a2.2 2.2 0 0 1 2.2 2.2v3.2a2.2 2.2 0 0 0 2.2 2.2h1.2" />
      <path d="M15.4 3.4h1.2a2.2 2.2 0 0 1 2.2 2.2v3.2A2.2 2.2 0 0 0 21 11v2a2.2 2.2 0 0 0-2.2 2.2v3.2a2.2 2.2 0 0 1-2.2 2.2h-1.2" />
    </>
  ),
  "git-branch": (
    <>
      <circle cx="6" cy="5" r="2.1" />
      <circle cx="6" cy="19" r="2.1" />
      <circle cx="18" cy="7" r="2.1" />
      <path d="M6 7.1v9.8M8.1 6.2h4.4A5.5 5.5 0 0 1 18 11.7V9" />
    </>
  ),
  "git-merge": (
    <>
      <circle cx="6" cy="18.4" r="2.2" />
      <circle cx="6" cy="5.6" r="2.2" />
      <circle cx="18" cy="12" r="2.2" />
      <path d="M6 7.8v8.4M8.2 18.4h2.4A5.4 5.4 0 0 0 16 13" />
    </>
  ),
  "git-fork": (
    <>
      <circle cx="6" cy="5" r="2.1" />
      <circle cx="18" cy="5" r="2.1" />
      <circle cx="12" cy="19" r="2.1" />
      <path d="M6 7.1v2.4a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.1M12 12.5V16.9" />
    </>
  ),
  workflow: (
    <>
      <rect x="3" y="3.4" width="6" height="6" rx="1.4" />
      <rect x="15" y="14.6" width="6" height="6" rx="1.4" />
      <rect x="3" y="14.6" width="6" height="6" rx="1.4" />
      <path d="M9 6.4h4.4a3 3 0 0 1 3 3v5.2M9 17.6h6" />
    </>
  ),
  split: (
    <>
      <circle cx="12" cy="4" r="1.9" />
      <circle cx="6" cy="20" r="1.9" />
      <circle cx="18" cy="20" r="1.9" />
      <path d="M12 5.9v3.4c0 2.1-1.7 3.8-3.8 3.8H6v5" />
      <path d="M12 9.3c0 2.1 1.7 3.8 3.8 3.8H18v5" />
    </>
  ),
  merge: (
    <>
      <circle cx="6" cy="4" r="1.9" />
      <circle cx="18" cy="4" r="1.9" />
      <circle cx="12" cy="20" r="1.9" />
      <path d="M6 5.9v3.4c0 2.1 1.7 3.8 3.8 3.8h4.4c2.1 0 3.8-1.7 3.8-3.8V5.9M12 13.1V18.1" />
    </>
  ),
  shuffle: <path d="M3.4 7h3.8c4 0 5.6 10 9.6 10h3.8M3.4 17h3.8c1.2 0 2.2-.9 3-2.2M14.6 8.9c.7-.8 1.4-1.3 2.2-1.3h3.8M15 4.8l3.2 2.2L15 9.2M15 14.8l3.2 2.2L15 19.2" />,
  repeat: (
    <>
      <path d="M17 2.8 20.4 6 17 9.2M3.6 12V9.4a3.4 3.4 0 0 1 3.4-3.4h13.4M7 21.2 3.6 18 7 14.8M20.4 12v2.6a3.4 3.4 0 0 1-3.4 3.4H3.6" />
    </>
  ),
  inbox: (
    <>
      <path d="M3.4 13.4 6 4h12l2.6 9.4v5.2a1.6 1.6 0 0 1-1.6 1.6H5a1.6 1.6 0 0 1-1.6-1.6v-5.2Z" />
      <path d="M3.4 13.4h5l1.2 2.2h4.8l1.2-2.2h5" />
    </>
  ),
  archive: (
    <>
      <rect x="3" y="4" width="18" height="4.6" rx="1.4" />
      <path d="M4.6 8.6v10.2A1.8 1.8 0 0 0 6.4 20.6h11.2a1.8 1.8 0 0 0 1.8-1.8V8.6M10 12.4h4" />
    </>
  ),
  package: (
    <>
      <path d="m12 3 8 4.4v9.2L12 21l-8-4.4V7.4Z" />
      <path d="m4 7.4 8 4.4 8-4.4M12 11.8V21M8 5.2l8 4.4" />
    </>
  ),
  box: (
    <>
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </>
  ),
  send: (
    <>
      <path d="m21 3-9.2 18-2-7.4L3 11.6 21 3Z" />
      <path d="m9.8 13.6 4.8-4.8" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2.2" />
      <path d="m3.8 6 8.2 6.4L20.2 6" />
    </>
  ),
  message: <path d="M4 4h16v11.4H9.4L4 20V4Z" />,
  messages: (
    <>
      <path d="M3.4 4.6h12.2v9.2H8.2L3.4 18V4.6Z" />
      <path d="M8.4 19.4V21l4.2-3.2h7.2V8.2h-2.6" />
    </>
  ),
  bell: (
    <>
      <path d="M6.4 9.6a5.6 5.6 0 0 1 11.2 0c0 5 2 6 2 6H4.4s2-1 2-6Z" />
      <path d="M9.8 19.2a2.4 2.4 0 0 0 4.4 0" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4.6 20.4a7.4 7.4 0 0 1 14.8 0" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8" r="3.6" />
      <path d="M3 20a6 6 0 0 1 12 0M16 4.8a3.6 3.6 0 0 1 0 6.4M17.4 14.2A5.4 5.4 0 0 1 21 19.4" />
    </>
  ),
  "user-check": (
    <>
      <circle cx="9.4" cy="8" r="3.9" />
      <path d="M3 20.2a6.4 6.4 0 0 1 12.8 0M15.6 12.6l2 2 3.8-4" />
    </>
  ),
  robot: (
    <>
      <rect x="4" y="7" width="16" height="12.4" rx="3" />
      <path d="M12 3.2v3.8M9 3.2h6" />
      <circle cx="9" cy="12.6" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="15" cy="12.6" r="1.2" fill="currentColor" stroke="none" />
      <path d="M9.4 16.2h5.2" />
    </>
  ),
  brain: (
    <>
      <path d="M9.6 4.2A3.2 3.2 0 0 0 5 7.2a3.1 3.1 0 0 0-1.6 5.4 3.2 3.2 0 0 0 2.4 5.4A3.1 3.1 0 0 0 12 20V4.6a3 3 0 0 0-2.4-.4Z" />
      <path d="M14.4 4.2A3.2 3.2 0 0 1 19 7.2a3.1 3.1 0 0 1 1.6 5.4 3.2 3.2 0 0 1-2.4 5.4A3.1 3.1 0 0 1 12 20" />
      <path d="M8.4 8.2h3.2M7.4 12.4h4.2M15.6 8.2h-3.2M16.6 12.4h-4.2" />
    </>
  ),
  wand: (
    <>
      <path d="m4.4 19.6 9.2-9.2M12.4 8.4l3.2 3.2" />
      <path d="M18.4 3.2v3.4M16.7 4.9h3.4M6.4 4.2l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6ZM19.2 15.4l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5.5-1.3Z" />
    </>
  ),
  flask: (
    <>
      <path d="M9.4 3.2h5.2M10.4 3.2v5.4L5.2 18a2.6 2.6 0 0 0 2.2 3.8h9.2a2.6 2.6 0 0 0 2.2-3.8l-5.2-9.4V3.2" />
      <path d="M7.6 14.4h8.8" />
    </>
  ),
  "test-tube": (
    <>
      <path d="M14.5 2v17.5a2.5 2.5 0 0 1-5 0V2" />
      <path d="M8 2h8.5" />
      <path d="M9.5 15h5" />
    </>
  ),
  rocket: (
    <>
      <path d="M12 3.2c3.2 2.2 4.8 5.8 4.4 10.4l-2.2 3.2h-4.4l-2.2-3.2C7.2 9 8.8 5.4 12 3.2Z" />
      <circle cx="12" cy="9.4" r="1.8" />
      <path d="M9.6 16.6 7.2 21l4-1.4M14.4 16.6l2.4 4.4-4-1.4" />
    </>
  ),
  briefcase: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2.2" />
      <path d="M8.4 7V5.2a1.8 1.8 0 0 1 1.8-1.8h3.6a1.8 1.8 0 0 1 1.8 1.8V7M3 12.4h18" />
    </>
  ),
  "door-open": (
    <>
      <path d="M4 20.4h16M6.4 20.4V3.6h10.2v16.8M9.6 12.4h.01" />
      <path d="m13.4 8.4 3.2 3.2-3.2 3.2" />
    </>
  ),
  signpost: (
    <>
      <path d="M12 3.2v17.2M6 5.4h9l2.4 2.6L15 10.6H6V5.4ZM9 10.6h9l2.4 2.6L18 15.8H9v-5.2Z" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3.4v4.2M15 3.4v4.2M6.8 7.6h10.4v4.2a5.2 5.2 0 0 1-10.4 0V7.6ZM12 17v3.6" />
    </>
  ),
  cable: (
    <>
      <path d="M4 8.4V4.6M8 8.4V4.6M3 8.4h6v3.2a3 3 0 0 1-6 0V8.4ZM16 15.4h3a2.6 2.6 0 0 1 2.6 2.6v1.4M19 15.4v-3.2a3 3 0 0 1 3-3" />
      <path d="M6 14.6v2.2a3 3 0 0 0 3 3h4" />
    </>
  ),
} as const satisfies Record<string, ReactNode>;
