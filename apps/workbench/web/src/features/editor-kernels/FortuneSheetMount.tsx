/**
 * Mature Spreadsheet Kernel Adapter (`FortuneSheetMount`) powered by `@fortune-sheet/react`.
 *
 * Provides real Excel-grade formula bar (`=SUM`, `=AVERAGE`, ...), multi-cell selection & copy/paste,
 * drag-fill, column/row resizing, cell styling, freeze panes, and multi-sheet tabs with bidirectional
 * conversion to Calcite's `{ name, headers, rows }` workspace save format.
 */
import { useMemo, useRef, type ComponentProps } from "react";
import { Workbook } from "@fortune-sheet/react";
import "@fortune-sheet/react/dist/index.css";
import { useLocale } from "../../lib/i18n.ts";

type FortuneSheetItem = ComponentProps<typeof Workbook>["data"][number];
type FortuneCellWithPos = NonNullable<FortuneSheetItem["celldata"]>[number];
type FortuneCellValue = NonNullable<FortuneCellWithPos["v"]>;

export interface CalciteSheetModel {
  name: string;
  headers: string[];
  rows: string[][];
}

export interface FortuneSheetMountProps {
  sheets: readonly CalciteSheetModel[];
  readOnly?: boolean;
  onSheetsChange: (nextSheets: CalciteSheetModel[]) => void;
}

function toFortuneCell(raw: string, isHeader: boolean): FortuneCellValue {
  const trimmed = raw.trim();
  if (!isHeader && trimmed.startsWith("=")) {
    return { f: trimmed, v: trimmed, m: trimmed };
  }
  if (!isHeader && trimmed !== "" && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return { v: n, m: raw };
  }
  return {
    v: raw,
    m: raw,
    ...(isHeader ? { bl: 1 } : {}),
  };
}

function buildFortuneSheets(sheets: readonly CalciteSheetModel[]): FortuneSheetItem[] {
  return sheets.map((s, idx) => {
    const celldata: FortuneCellWithPos[] = [];
    const colCount = Math.max(12, s.headers.length + 4);
    const rowCount = Math.max(30, s.rows.length + 12);
    s.headers.forEach((h, c) => {
      if (h !== "") celldata.push({ r: 0, c, v: toFortuneCell(h, true) });
    });
    s.rows.forEach((row, rIdx) => {
      row.forEach((val, c) => {
        if (val !== undefined && val !== "") {
          celldata.push({ r: rIdx + 1, c, v: toFortuneCell(val, false) });
        }
      });
    });
    return {
      id: `sheet-${idx}`,
      name: s.name || `Sheet${idx + 1}`,
      order: idx,
      status: idx === 0 ? 1 : 0,
      row: rowCount,
      column: colCount,
      celldata,
    };
  });
}

function cellToString(cell: FortuneCellValue | null | undefined): string {
  if (!cell) return "";
  if (typeof cell.f === "string" && cell.f.trim() !== "") return cell.f;
  if (typeof cell.m === "string" && cell.m !== "") return cell.m;
  if (cell.v !== undefined && cell.v !== null) return String(cell.v);
  return "";
}

function extractCalciteSheets(fortuneSheets: readonly FortuneSheetItem[]): CalciteSheetModel[] {
  return fortuneSheets.map((fs, idx) => {
    const grid = fs.data ?? [];
    let maxRow = 0;
    let maxCol = 0;
    for (let r = 0; r < grid.length; r++) {
      const row = grid[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c++) {
        if (cellToString(row[c]) !== "") {
          if (r > maxRow) maxRow = r;
          if (c > maxCol) maxCol = c;
        }
      }
    }
    const colCount = Math.max(1, maxCol + 1);
    const headerRow = grid[0] ?? [];
    const headers: string[] = [];
    for (let c = 0; c < colCount; c++) {
      headers.push(cellToString(headerRow[c]) || `Col ${c + 1}`);
    }
    const rows: string[][] = [];
    for (let r = 1; r <= maxRow; r++) {
      const srcRow = grid[r] ?? [];
      const line: string[] = [];
      let nonEmpty = false;
      for (let c = 0; c < colCount; c++) {
        const val = cellToString(srcRow[c]);
        if (val !== "") nonEmpty = true;
        line.push(val);
      }
      if (nonEmpty) rows.push(line);
    }
    return { name: fs.name || `Sheet${idx + 1}`, headers, rows };
  });
}

export function FortuneSheetMount(props: FortuneSheetMountProps) {
  const { sheets, readOnly = false, onSheetsChange } = props;
  const [locale] = useLocale();
  const initialData = useMemo(() => buildFortuneSheets(sheets), []);
  const onChangeRef = useRef(onSheetsChange);
  onChangeRef.current = onSheetsChange;
  const lastDigestRef = useRef<string>(JSON.stringify(sheets));

  const handleChange = (data: FortuneSheetItem[]) => {
    if (readOnly) return;
    const next = extractCalciteSheets(data);
    const digest = JSON.stringify(next);
    if (digest === lastDigestRef.current) return;
    lastDigestRef.current = digest;
    onChangeRef.current(next);
  };

  return (
    <div className="fortune-sheet-stage" data-testid="fortune-sheet-mount" data-editor-kernel="fortune-sheet">
      <div className="fortune-sheet-inner">
        <Workbook
          data={initialData}
          lang={locale === "en-US" ? "en" : "zh"}
          showToolbar={!readOnly}
          showFormulaBar={!readOnly}
          showSheetTabs={true}
          allowEdit={!readOnly}
          onChange={handleChange}
        />
      </div>
    </div>
  );
}
