/**
 * U03 Node card style & presentation helpers (zero React, AG-02 compliant).
 */
import type { NodeClassId } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { CalciteFlowNodeData, DisplayAttachment } from "./node-card-types.ts";
import { NODE_BG, tintBg } from "./node-card-tokens.ts";

export interface NodeBorderRadiusResult {
  readonly classBorderRadius: string | number;
  readonly borderRadius: number;
  readonly resolvedBorderRadius: string | number;
}

export function resolveNodeBorderRadius(params: {
  data: CalciteFlowNodeData;
  nodeClass: NodeClassId;
  isCircle: boolean;
  isEllipse: boolean;
  isCompact: boolean;
  isDiamond: boolean;
  isChamber: boolean;
  isMediaFrame: boolean;
  isCollapsed: boolean;
  chamberBus?: "in" | "out";
  bundleMode?: string;
}): NodeBorderRadiusResult {
  const {
    data,
    nodeClass,
    isCircle,
    isEllipse,
    isCompact,
    isDiamond,
    isChamber,
    isMediaFrame,
    isCollapsed,
    chamberBus,
    bundleMode,
  } = params;
  const classBorderRadius: string | number =
    isCircle || isEllipse
      ? "50%"
      : typeof data.borderRadius === "number"
        ? data.borderRadius
        : isCompact
          ? 999
          : isDiamond
            ? 20
            : chamberBus
              ? 12
              : 14;
  const borderRadius = typeof classBorderRadius === "number" ? classBorderRadius : 14;
  const resolvedBorderRadius: string | number =
    isCollapsed && (isCircle || isEllipse) ? 999 : classBorderRadius;
  return { classBorderRadius, borderRadius, resolvedBorderRadius };
}

export function resolveCardBackground(params: {
  data: CalciteFlowNodeData;
  nodeClass: NodeClassId;
  authorityTint?: string;
  chamberBus?: "in" | "out";
  isChamber: boolean;
  isDiamond: boolean;
  isMediaFrame: boolean;
  diffBg?: string;
}): string {
  const {
    data,
    nodeClass,
    authorityTint,
    chamberBus,
    isChamber,
    isDiamond,
    diffBg,
  } = params;
  return (
    data.surfaceColor ??
    (authorityTint
      ? `linear-gradient(180deg, ${tintBg(authorityTint, 13)} 0%, ${NODE_BG} 100%)`
      : chamberBus === "in"
        ? `linear-gradient(180deg, ${tintBg("#0EA5E9", 9)} 0%, ${NODE_BG} 100%)`
        : chamberBus === "out"
          ? `linear-gradient(180deg, ${tintBg("#7C3AED", 9)} 0%, ${NODE_BG} 100%)`
          : isChamber
            ? `linear-gradient(180deg, ${tintBg("#6366F1", 8)} 0%, ${NODE_BG} 26%)`
            : isDiamond
              ? `linear-gradient(135deg, ${tintBg("#EAB308", 8)} 0%, ${NODE_BG} 100%)`
              : nodeClass === "knowledge"
                ? `linear-gradient(180deg, ${tintBg("#D97706", 8)} 0%, ${NODE_BG} 26%)`
                : nodeClass === "resource"
                  ? `linear-gradient(180deg, ${tintBg("#0EA5E9", 8)} 0%, ${NODE_BG} 26%)`
                  : nodeClass === "bundle_ops"
                    ? `linear-gradient(180deg, ${tintBg("#06B6D4", 8)} 0%, ${NODE_BG} 26%)`
                    : nodeClass === "delivery"
                      ? `linear-gradient(180deg, ${tintBg("#10B981", 8)} 0%, ${NODE_BG} 26%)`
                      : nodeClass === "media_image"
                        ? `linear-gradient(180deg, ${tintBg("#7C3AED", 8)} 0%, ${NODE_BG} 26%)`
                        : nodeClass === "media_video"
                          ? `linear-gradient(180deg, ${tintBg("#DB2777", 8)} 0%, ${NODE_BG} 26%)`
                          : nodeClass === "script"
                            ? `linear-gradient(180deg, ${tintBg("#0D9488", 8)} 0%, ${NODE_BG} 26%)`
                            : diffBg ?? NODE_BG)
  );
}

export function resolveManagementWorkStatus(params: {
  data: CalciteFlowNodeData;
  isAssistantAuthority: boolean;
  managementBusy: boolean;
  locale: LocaleId;
}): string {
  const { data, isAssistantAuthority, managementBusy, locale } = params;
  if (data.runState === "running") return pickLocale(locale, "执行中", "Running");
  if (data.runState === "failed") return pickLocale(locale, "失败", "Failed");
  if (data.runState === "complete") return pickLocale(locale, "已完成", "Done");
  if (isAssistantAuthority) {
    return data.authorityThreadId?.trim()
      ? pickLocale(locale, "待命", "Standby")
      : pickLocale(locale, "未绑定会话", "Unbound");
  }
  switch (data.commanderStatus) {
    case "parsing_order":
      return pickLocale(locale, "解析 order", "Parsing order");
    case "planning":
      return pickLocale(locale, "制定计划", "Planning");
    case "executing":
    case "working":
      return pickLocale(locale, "执行中", "Working");
    case "waiting":
      return pickLocale(locale, "等待中", "Waiting");
    case "awaiting_review":
      return pickLocale(locale, "待验收", "Awaiting Review");
    case "blocked":
      return pickLocale(locale, "受阻", "Blocked");
    case "reporting":
      return pickLocale(locale, "汇报中", "Reporting");
    case "done":
      return pickLocale(locale, "已完成", "Done");
    case "rework":
      return pickLocale(locale, "返工中", "Rework");
    default:
      return managementBusy
        ? pickLocale(locale, "执行中", "Working")
        : pickLocale(locale, "待命", "Idle");
  }
}

export function resolveDisplayAttachments(
  data: CalciteFlowNodeData,
  attachments: readonly { id?: string; kind: string; uri: string; name?: string; mimeType?: string }[],
): DisplayAttachment[] {
  if (Array.isArray(data.resolvedAttachments) && data.resolvedAttachments.length > 0) {
    return data.resolvedAttachments;
  }
  return attachments.map((att) => ({
    id: att.id,
    kind: att.kind,
    uri: att.uri,
    name: att.name,
    mimeType: att.mimeType,
    resolvedUrl: /^(https?:|data:|blob:)/.test(att.uri) ? att.uri : undefined,
  }));
}

export function resolveCollectionDisplayMeta(
  data: CalciteFlowNodeData,
  displayAttachments: DisplayAttachment[],
  locale: LocaleId,
) {
  const collectionKind = data.classCard?.collectionKind ?? "shelf";
  const collectionAuto = data.classCard?.collectionAuto === true;
  const collectionKindLabel =
    collectionKind === "album"
      ? pickLocale(locale, "相册", "Album")
      : collectionKind === "document"
        ? pickLocale(locale, "文档篮", "Docs")
        : collectionKind === "basket"
          ? pickLocale(locale, "产物篮", "Basket")
          : collectionKind === "folder"
            ? pickLocale(locale, "文件夹", "Folder")
            : pickLocale(locale, "资源栏", "Shelf");
  const configuredCollectionUris = new Set((data.classCard?.collectionItems ?? []).map((item) => item.uri));
  const collectionDisplayAttachments =
    data.nodeClass === "collection" && data.classCard?.collectionItems && collectionKind !== "basket"
      ? displayAttachments.filter((item) => configuredCollectionUris.has(item.uri))
      : displayAttachments;
  const collectionDisplayMedia = collectionDisplayAttachments.filter(
    (item) => item.kind === "image" || item.kind === "video" || item.kind === "audio",
  );
  const collectionDisplayFiles = collectionDisplayAttachments.filter(
    (item) => item.kind === "text" || item.kind === "file",
  );
  const collectionPreviewFamily = data.classCard?.collectionPreviewFamily ?? "mixed";
  return {
    collectionKind,
    collectionAuto,
    collectionKindLabel,
    configuredCollectionUris,
    collectionDisplayAttachments,
    collectionDisplayMedia,
    collectionDisplayFiles,
    collectionPreviewFamily,
  };
}
