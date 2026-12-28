/**
 * U03 Shared top decorative strip and unified expanded/collapsed card header.
 */
import type { NodeClassId } from "../../../types.ts";
import { AttachmentIcon, ElementIcon, NodeClassIcon, UiIcon } from "../../../components/icons.tsx";
import { getNodeClassSpec } from "../../../lib/node-kind-registry.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData } from "../node-card-types.ts";
import { NodeChevronIcon } from "../node-card-ports.tsx";
import { CLASS_TAG_EN_MAP, NODE_CLASS_EN_LABELS, RunStateMark } from "../node-card-i18n.tsx";
import { INK, LINE, MUTED, NODE_BG, tintBg, tintBorder, tintFg } from "../node-card-tokens.ts";

export interface NodeCardHeaderBarProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly color: string;
  readonly tone: { bg: string; fg: string; border: string };
  readonly diff: { bg: string; fg: string; border: string } | null;
  readonly localizedStatusLabel: string;
  readonly isCollapsed: boolean;
  readonly isBypassed: boolean;
  readonly isManagementNode: boolean;
  readonly isWebSource: boolean;
  readonly isMediaFrame?: boolean;
  readonly attachmentCount?: number;
  readonly isBrowserOperator: boolean;
  readonly isDesktopOperator: boolean;
  readonly isChamber: boolean;
  readonly classBadge: string;
  readonly showSection: (sectionId: string) => boolean;
}

export function NodeCardHeaderBar({
  data,
  nodeClass,
  locale,
  color,
  tone,
  diff,
  localizedStatusLabel,
  isCollapsed,
  isBypassed,
  isManagementNode,
  isWebSource,
  isMediaFrame,
  attachmentCount = 0,
  isBrowserOperator,
  isDesktopOperator,
  isChamber,
  classBadge,
  showSection,
}: NodeCardHeaderBarProps) {
  const classSpec = getNodeClassSpec(nodeClass);
  const hasBreakpoint = data.hasBreakpoint === true;
  const isPausedAtBreakpoint = data.isPausedAtBreakpoint === true;
  const mediaKindLabel = isMediaFrame
    ? data.isBoardNode
      ? pickLocale(locale, "手绘白板", "Whiteboard")
      : data.mediaPreviewKind === "image"
        ? pickLocale(locale, "图片素材", "Image")
        : data.mediaPreviewKind === "video"
          ? pickLocale(locale, "视频素材", "Video")
          : data.mediaPreviewKind === "audio"
            ? pickLocale(locale, "音频素材", "Audio")
            : pickLocale(locale, "媒体素材", "Media")
    : null;
  return (
    <>
      {/* 统一顶部装饰条：严格受 .calcite-node-clip 内弧裁切，零顶角外溢；各节点大类用统一 3px 色带保持高一致性 */}
      {nodeClass === "gate" && <div className="calcite-gate-hazard-bar" aria-hidden="true" />}
      {nodeClass === "media_video" && <div className="calcite-film-sprockets" aria-hidden="true" />}
      {nodeClass !== "gate" &&
        nodeClass !== "media_video" &&
        !isManagementNode && (
        <div
          className="calcite-node-accent-strip"
          aria-hidden="true"
          style={{
            height: 3,
            background:
              nodeClass === "media_image"
                ? "linear-gradient(90deg, var(--violet) 0%, color-mix(in srgb, var(--violet) 78%, var(--surface-1)) 100%)"
                : nodeClass === "verifier"
                  ? "linear-gradient(90deg, var(--red) 0%, var(--coral) 100%)"
                  : color,
            opacity: 0.92,
            flex: "none",
          }}
        />
      )}

      {/* 头部：展开与折叠共用 100% 同一顶栏骨架（含图片/媒体画框与脚本卡），确保收缩与展开零视觉突变 */}
      <div
        className="calcite-node-header"
        data-testid={isCollapsed ? `flow-node-collapsed-pill-${data.uid}` : undefined}
        style={{
          display: isManagementNode ? "none" : "flex",
          alignItems: "center",
          gap: 6,
          padding: isCollapsed ? "5px 10px" : "7px 10px",
          minHeight: isCollapsed ? 48 : 53,
          boxSizing: "border-box",
          flex: isCollapsed ? 1 : "none",
          background: tintBg(color, 10),
          borderBottom: isCollapsed ? "none" : `1px solid ${tintBorder(color, 24)}`,
        }}
      >
        {data.onToggleCollapse && (
          <button
            type="button"
            className="nodrag nopan calcite-node-collapse-btn"
            data-testid={`flow-node-collapse-${data.uid}`}
            title={
              isCollapsed
                ? pickLocale(locale, "展开节点", "Expand node")
                : pickLocale(locale, "折叠节点", "Collapse node")
            }
            aria-label={
              isCollapsed
                ? pickLocale(locale, "展开节点", "Expand node")
                : pickLocale(locale, "折叠节点", "Collapse node")
            }
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              data.onToggleCollapse?.();
            }}
            style={{
              width: 18,
              height: 18,
              marginLeft: 0,
              padding: 0,
              border: "none",
              borderRadius: 6,
              background: "transparent",
              color: MUTED,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              flex: "none",
            }}
          >
            <NodeChevronIcon collapsed={isCollapsed} />
          </button>
        )}
        <span
          style={{
            width: 24,
            height: 24,
            flex: "none",
            borderRadius: 7,
            display: "grid",
            placeItems: "center",
            color: tintFg(color, 44),
            background: tintBg(color, 14),
            border: `1px solid ${tintBorder(color, 34)}`,
          }}
        >
          {isMediaFrame && (data.isBoardNode || data.mediaPreviewKind) ? (
            data.isBoardNode ? (
              <UiIcon name="pen-tool" size={14} />
            ) : (
              <AttachmentIcon kind={data.mediaPreviewKind} size={14} />
            )
          ) : data.prefabIcon ? (
            <ElementIcon icon={data.prefabIcon} nodeClass={nodeClass} size={14} />
          ) : (
            <NodeClassIcon
              nodeClass={nodeClass}
              size={14}
              isWebSource={isWebSource}
              isBrowserOperator={isBrowserOperator}
              isDesktopOperator={isDesktopOperator}
            />
          )}
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
            <strong
              title={data.label}
              style={{
                flex: "1 1 auto",
                minWidth: 72,
                fontSize: 12.5,
                fontWeight: 700,
                lineHeight: isCollapsed ? 1.25 : 1.35,
                letterSpacing: "-.01em",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: INK,
              }}
            >
              {data.label}
            </strong>
            {(hasBreakpoint || isPausedAtBreakpoint) && (
              <span
                className={`calcite-node-bp-badge${isPausedAtBreakpoint ? " is-paused" : ""}`}
                data-testid="node-breakpoint-badge"
                data-paused={isPausedAtBreakpoint ? "true" : "false"}
                title={
                  isPausedAtBreakpoint
                    ? pickLocale(
                        locale,
                        "断点已命中：运行已暂停于此节点，可在上方断点栏放行或修改输出",
                        "Paused at breakpoint: resume or edit output from the breakpoint bar",
                      )
                    : pickLocale(
                        locale,
                        "已设置运行断点：执行到此节点时将自动暂停",
                        "Breakpoint enabled: execution will pause on this node",
                      )
                }
              >
                <span className="calcite-node-bp-dot" aria-hidden="true" />
                <span>
                  {isPausedAtBreakpoint
                    ? data.runState === "complete"
                      ? pickLocale(locale, "断点待检", "BP Check")
                      : pickLocale(locale, "断点暂停", "BP Paused")
                    : "BP"}
                </span>
              </span>
            )}
            {isBypassed && (
              <span
                className="calcite-node-bypass-badge"
                data-testid="node-bypass-badge"
                title={pickLocale(locale, "已旁路：运行跳过此节点并直通上游输出（Ctrl+B 恢复）", "Bypassed: skipped at runtime with pass-through (Ctrl+B to restore)")}
              >
                {pickLocale(locale, "已旁路", "Bypassed")}
              </span>
            )}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              marginTop: 2,
              minWidth: 0,
              flexWrap: isCollapsed ? "nowrap" : "wrap",
              overflow: isCollapsed ? "hidden" : "visible",
            }}
          >
            <span
              data-testid={`flow-node-class-badge-${data.uid}`}
              style={{
                fontSize: 8.5,
                fontWeight: 700,
                padding: "0.5px 5.5px",
                borderRadius: 999,
                background: tintBg(color, 15),
                color: tintFg(color, 36),
                border: `1px solid ${tintBorder(color, 38)}`,
                flex: "0 1 auto",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {mediaKindLabel
                ? mediaKindLabel
                : nodeClass === "script" && data.classCard?.scriptRuntime
                  ? data.classCard.scriptRuntime === "system"
                    ? pickLocale(locale, "内置工具", "Built-in Tool")
                    : data.classCard.scriptRuntime === "js"
                      ? pickLocale(locale, "脚本", "Script")
                      : data.classCard.scriptRuntime === "python"
                        ? "Python"
                        : pickLocale(locale, "命令", "Command")
                  : nodeClass === "knowledge" && data.classCard?.knowledgeKind
                    ? data.classCard.knowledgeKind === "rag"
                      ? pickLocale(locale, "资料检索", "RAG")
                      : data.classCard.knowledgeKind === "memory"
                        ? pickLocale(locale, "记忆", "Memory")
                        : data.classCard.knowledgeKind === "workspace_dir"
                          ? pickLocale(locale, "目录", "Directory")
                          : data.classCard.knowledgeKind === "cabinet"
                            ? pickLocale(locale, "文件柜", "File Cabinet")
                            : data.classCard.knowledgeKind === "library"
                              ? pickLocale(locale, "全馆检索", "Library")
                              : pickLocale(locale, "错题本", "Mistake Book")
                    : data.isBoardNode
                      ? pickLocale(locale, "手绘白板", "Whiteboard")
                      : isWebSource
                        ? pickLocale(locale, "网页资源", "Web Source")
                        : isChamber
                          ? pickLocale(locale, "子流程", "Chamber")
                          : data.classTag && data.classTag !== classSpec.shortTag
                            ? (locale === "en-US" ? (CLASS_TAG_EN_MAP[data.classTag] ?? data.classTag) : data.classTag)
                            : pickLocale(locale, classSpec.label, NODE_CLASS_EN_LABELS[nodeClass])}
            </span>
            {isMediaFrame && attachmentCount > 1 && (
              <span
                style={{
                  fontSize: 8.5,
                  fontWeight: 600,
                  color: MUTED,
                  whiteSpace: "nowrap",
                  flex: "none",
                }}
              >
                ×{attachmentCount}
              </span>
            )}
            {data.authorityRole && (
              <span
                data-testid={`node-authority-badge-${data.uid}`}
                title={
                  data.authorityRole === "assistant"
                    ? pickLocale(
                        locale,
                        "AI 助手：全局秘书/总协调，不显示辖区颜色，不能成为芯片成员",
                        "AI Assistant: global coordinator, not bound to a jurisdiction or chip",
                      )
                    : data.authorityRole === "supervisor"
                      ? pickLocale(locale, "督工：验收/修正，无指挥权", "Supervisor: QA review & revision, no command authority")
                      : pickLocale(
                          locale,
                          `指挥官 ${data.authorityCommanderId ?? "C-01"} · L${data.authorityLevel ?? 1} · ${data.authoritySkills?.length ?? 0} 个 skills`,
                          `Commander ${data.authorityCommanderId ?? "C-01"} · L${data.authorityLevel ?? 1} · ${data.authoritySkills?.length ?? 0} skills`,
                        )
                }
                style={{
                  flex: "none",
                  padding: "1.5px 6px",
                  borderRadius: 999,
                  fontSize: 8.5,
                  fontWeight: 700,
                  whiteSpace: "nowrap",
                  background: data.authorityRole === "assistant"
                    ? "color-mix(in srgb, var(--yellow) 18%, var(--surface-1))"
                    : `color-mix(in srgb, ${data.authorityColor ?? "var(--violet)"} 13%, var(--surface-1))`,
                  color: data.authorityRole === "assistant" ? "var(--warn-ink)" : (data.authorityColor ?? "var(--violet)"),
                  border: `1px solid ${data.authorityRole === "assistant" ? "color-mix(in srgb, var(--yellow) 45%, var(--surface-1))" : `color-mix(in srgb, ${data.authorityColor ?? "var(--violet)"} 40%, var(--border))`}`,
                }}
              >
                {data.authorityRole === "assistant"
                  ? pickLocale(locale, "AI 助手 · 全局", "AI Assistant · Global")
                  : data.authorityRole === "supervisor"
                    ? pickLocale(locale, "督工 · 验收", "Supervisor · QA")
                    : `${data.authorityCommanderId ?? "C-01"} · L${data.authorityLevel ?? 1}`}
              </span>
            )}
            {data.authorityRole === "assistant" && (
              <button
                type="button"
                className="nodrag nopan"
                data-testid={`assistant-open-thread-${data.uid}`}
                disabled={!data.authorityThreadId}
                title={
                  data.authorityThreadId
                    ? pickLocale(
                        locale,
                        `打开侧边栏会话 ${data.authorityThreadTitle || data.authorityThreadId}`,
                        `Open sidebar thread ${data.authorityThreadTitle || data.authorityThreadId}`,
                      )
                    : pickLocale(
                        locale,
                        "尚未绑定侧边栏会话；请在属性中填写 Thread ID",
                        "No sidebar thread linked; set Thread ID in properties",
                      )
                }
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  window.dispatchEvent(
                    new CustomEvent("calcite:open-assistant-thread", {
                      detail: { threadId: data.authorityThreadId },
                    }),
                  );
                }}
                style={{
                  flex: "none",
                  padding: "1.5px 6px",
                  borderRadius: 999,
                  border: "1px solid color-mix(in srgb, var(--yellow) 45%, var(--border))",
                  background: "color-mix(in srgb, var(--yellow) 12%, var(--surface-1))",
                  color: "var(--text-1)",
                  fontSize: 8.5,
                  fontWeight: 700,
                  cursor: data.authorityThreadId ? "pointer" : "not-allowed",
                  opacity: data.authorityThreadId ? 1 : 0.55,
                }}
              >
                {pickLocale(locale, "打开会话", "Open Thread")}
              </button>
            )}
            {nodeClass === "gate" && data.runState === "ready" && data.diffState === "none" && (
              <span
                style={{
                  flex: "none",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  padding: "0.5px 6px",
                  borderRadius: 999,
                  fontSize: 8,
                  fontWeight: 700,
                  lineHeight: 1.35,
                  whiteSpace: "nowrap",
                  background: tone.bg,
                  color: tone.fg,
                  border: `1px solid ${tone.border}`,
                }}
              >
                <UiIcon name="pause" size={9} /> {pickLocale(locale, "待确认", "Pending")}
              </span>
            )}
            {nodeClass === "knowledge" && data.classCard?.allowWriteBack && showSection("mode") ? (
              <span
                data-testid={`knowledge-writeback-${data.uid}`}
                style={{
                  fontSize: 8,
                  fontWeight: 700,
                  padding: "0.5px 5px",
                  borderRadius: 999,
                  background: tintBg("var(--yellow)", 16),
                  color: tintFg("var(--warn-ink)", 36),
                  border: `1px solid ${tintBorder("var(--yellow)", 44)}`,
                  flex: "none",
                }}
              >
                <UiIcon name="edit" size={9} /> {pickLocale(locale, "回写", "Write-back")}
              </span>
            ) : null}
            {(data.runState !== "ready" || data.diffState !== "none") && (
              <span
                data-testid={`flow-node-status-pill-${data.uid}`}
                style={{
                  marginLeft: "auto",
                  flexShrink: 0,
                  padding: "1px 6px",
                  borderRadius: 999,
                  fontSize: 8.5,
                  fontWeight: 700,
                  lineHeight: 1.45,
                  whiteSpace: "nowrap",
                  background: diff ? diff.bg : tone.bg,
                  color: diff ? diff.fg : tone.fg,
                  border: `1px solid ${diff ? diff.border : tone.border}`,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                <RunStateMark runState={data.runState} diffState={data.diffState} lastVerdict={data.lastVerdict} />
                {localizedStatusLabel}
              </span>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
