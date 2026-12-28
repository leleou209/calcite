/**
 * Canonical z-index scale for Calcite Workbench (U02 UI Kit · 01 §2.2).
 *
 * 1–9   : backdrops / canvas grid texture
 * 10–25 : cards / nodes / floating canvas bars
 * 26–35 : topbar / handles / sticky headers
 * 40–60 : splitters / context menus
 * 100–150: modals / dialogs
 * 200–250: portals (Select / DropdownMenu / Popover)
 * 300+  : emergency stop / critical toasts
 */
export const Z_INDEX = {
  backdrop: 1,
  canvasUnderlay: 5,
  card: 10,
  cardActive: 20,
  floatingBar: 25,
  topbar: 28,
  stickyHeader: 30,
  handle: 35,
  splitter: 40,
  contextMenu: 55,
  modalBackdrop: 100,
  modalCard: 120,
  portal: 200,
  tooltip: 240,
  emergencyToast: 300,
} as const;

export type ZIndexLayer = keyof typeof Z_INDEX;
