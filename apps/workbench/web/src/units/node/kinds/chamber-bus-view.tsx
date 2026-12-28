/**
 * U03 Chamber internal input/output bus dedicated card body.
 */
import type { FlowHandleSpec } from "../../../lib/flow-graph.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData } from "../node-card-types.ts";
import { localizePortDataTypeText, localizePortNameText } from "../node-card-i18n.tsx";
import { CHIP_BG, DIVIDER, INK, LINE, MUTED, NODE_BG, tintBg, tintBorder, tintFg } from "../node-card-tokens.ts";

export interface ChamberBusViewProps {
  readonly data: CalciteFlowNodeData;
  readonly chamberBus: "in" | "out";
  readonly borderRadius: number;
  readonly handles: { targets: FlowHandleSpec[]; sources: FlowHandleSpec[] };
  readonly locale: LocaleId;
}

export function ChamberBusView({
  data,
  chamberBus,
  borderRadius,
  handles,
  locale,
}: ChamberBusViewProps) {
  return (
        <div
          data-testid={`chamber-bus-${chamberBus}`}
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            borderRadius: borderRadius - 1,
            overflow: "hidden",
            borderLeft: chamberBus === "in" ? "4px solid var(--blue)" : undefined,
            borderRight: chamberBus === "out" ? "4px solid var(--violet)" : undefined,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              height: 34,
              boxSizing: "border-box",
              padding: "0 10px",
              borderBottom: `1px solid ${DIVIDER}`,
              background: chamberBus === "in" ? tintBg("var(--blue)", 11) : tintBg("var(--violet)", 11),
              flex: "none",
            }}
          >
            <strong
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                color: chamberBus === "in" ? tintFg("var(--blue)", 40) : tintFg("var(--violet)", 40),
                letterSpacing: "0.01em",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {chamberBus === "in"
                ? pickLocale(locale, "子流程入口", "Chamber Input")
                : pickLocale(locale, "子流程出口", "Chamber Output")}
            </strong>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none" }}>
              <span
                style={{
                  fontSize: 8.5,
                  fontWeight: 700,
                  padding: "1px 6px",
                  borderRadius: 999,
                  background: NODE_BG,
                  border: `1px solid ${LINE}`,
                  color: MUTED,
                  flex: "none",
                }}
              >
                {(() => {
                  const pinCount = (chamberBus === "in" ? handles.sources : handles.targets).length;
                  return pickLocale(locale, `${pinCount} 个接口`, pinCount === 1 ? "1 pin" : `${pinCount} pins`);
                })()}
              </span>
              {data.onAddChamberPin ? (
                <button
                  type="button"
                  className="nodrag nopan"
                  data-testid={`chamber-bus-add-pin-${chamberBus}`}
                  title={
                    chamberBus === "in"
                      ? pickLocale(locale, "新增输入接口", "Add input pin")
                      : pickLocale(locale, "新增输出接口", "Add output pin")
                  }
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    data.onAddChamberPin?.();
                  }}
                  style={{
                    width: 18,
                    height: 18,
                    padding: 0,
                    borderRadius: 6,
                    border: `1px solid ${LINE}`,
                    background: NODE_BG,
                    color: chamberBus === "in" ? tintFg("var(--blue)", 40) : tintFg("var(--violet)", 40),
                    fontSize: 12,
                    fontWeight: 700,
                    lineHeight: "16px",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  +
                </button>
              ) : null}
            </span>
          </div>
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflow: "visible",
              padding: "8px 8px",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {(chamberBus === "in" ? handles.sources : handles.targets).length === 0 ? (
              <div style={{ fontSize: 9.5, color: MUTED, padding: "8px 2px", textAlign: "center" }}>
                {pickLocale(locale, "暂无接口 · 点右上 + 或在外部连线新增", "No pins yet · click + or wire from outside")}
              </div>
            ) : (
              (chamberBus === "in" ? handles.sources : handles.targets).map((pin) => {
                const pinName = localizePortNameText(pin.rawLabel ?? pin.label.replace(/\s*\([^)]+\)$/, ""), locale);
                const typeLabel = localizePortDataTypeText(pin.dataType, locale);
                const unwired = pin.busUsageCount === 0;
                const pinOutput = chamberBus === "out" ? data.busPinOutputs?.[pin.id]?.trim() : undefined;
                const pinOutputSingleLine = pinOutput ? pinOutput.replace(/\s+/g, " ") : undefined;
                return (
                  <div
                    key={pin.id}
                    data-testid={`chamber-bus-pin-${pin.id}`}
                    style={{
                      height: pinOutputSingleLine ? 50 : 30,
                      boxSizing: "border-box",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "center",
                      gap: pinOutputSingleLine ? 2 : 0,
                      padding: pinOutputSingleLine ? "3px 6px" : "0 6px",
                      borderRadius: 6,
                      background: unwired ? "var(--surface-2)" : NODE_BG,
                      border: `1px solid ${pinOutputSingleLine ? tintBorder("var(--green)", 48) : unwired ? LINE : tintBorder(pin.color, 44)}`,
                      fontSize: 9.5,
                      flex: "none",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 5,
                        minWidth: 0,
                        width: "100%",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0, flex: 1 }}>
                        <span
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 999,
                            background: pin.color,
                            flex: "none",
                          }}
                        />
                        <span
                          title={pinName}
                          style={{
                            fontWeight: 600,
                            color: unwired ? MUTED : INK,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {pinName}
                        </span>
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 3, flex: "none" }}>
                        <span
                          style={{
                            fontSize: 8.5,
                            padding: "0.5px 5px",
                            borderRadius: 999,
                            background: tintBg(pin.color, 16),
                            color: tintFg(pin.color, 36),
                            fontWeight: 600,
                          }}
                        >
                          {typeLabel}
                        </span>
                        {unwired ? (
                          <span
                            data-testid={`chamber-bus-pin-unwired-${pin.id}`}
                            style={{
                              fontSize: 8,
                              padding: "0.5px 4px",
                              borderRadius: 999,
                              background: CHIP_BG,
                              border: `1px solid ${LINE}`,
                              color: MUTED,
                              fontWeight: 600,
                            }}
                          >
                            {pickLocale(locale, "未连线", "Unwired")}
                          </span>
                        ) : null}
                        {data.onRemoveChamberPin ? (
                          <button
                            type="button"
                            className="nodrag nopan"
                            data-testid={`chamber-bus-remove-pin-${pin.id}`}
                            aria-label={pickLocale(locale, `移除接口 ${pinName}`, `Remove pin ${pinName}`)}
                            title={pickLocale(locale, `移除接口「${pinName}」（同步移除外部接口）`, `Remove pin "${pinName}" (also removes outer port)`)}
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              data.onRemoveChamberPin?.(pin.id);
                            }}
                            style={{
                              width: 16,
                              height: 16,
                              padding: 0,
                              marginLeft: 1,
                              borderRadius: 4,
                              border: "1px solid transparent",
                              background: "transparent",
                              color: MUTED,
                              fontSize: 11,
                              lineHeight: "14px",
                              cursor: "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <UiIcon name="close" size={10} />
                          </button>
                        ) : null}
                      </span>
                    </div>
                    {pinOutputSingleLine ? (
                      <div
                        data-testid={`chamber-bus-pin-output-${pin.id}`}
                        title={pinOutput}
                        style={{
                          fontSize: 8.5,
                          lineHeight: "16px",
                          color: tintFg("var(--green)", 36),
                          background: tintBg("var(--green)", 15),
                          borderRadius: 4,
                          padding: "0 5px",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <UiIcon name="check" size={9} /> {pinOutputSingleLine}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>
  );
}
