/**
 * U03 Node Unit UI view slot hydration.
 *
 * Binds concrete React `CardBody` and `HeaderBadge` implementations into
 * `NODE_UNIT_REGISTRY` for every `NodeClassId` in `SHARED_NODE_SPECS`.
 */
import type { ComponentType } from "react";
import type { NodeClassId } from "../../types.ts";
import type { NodeCardBodyProps, NodeCardHeaderProps } from "./node-card-types.ts";
import { SHARED_NODE_SPECS, registerNodeUnitView } from "./node-unit-registry.ts";
import { dispatchOpenCollectionEditor } from "./node-card-interactions.ts";
import { NodeCardHeaderBar } from "./kinds/node-card-header.tsx";
import { MediaImageCardBody, MediaVideoCardBody } from "./kinds/media-and-source-cards.tsx";
import { CollectionNodeBody } from "./kinds/management-and-collection-views.tsx";
import { SpecialistControlSections } from "./kinds/specialist-and-control-cards.tsx";
import { DeliveryAndPreviewSections } from "./kinds/agent-trigger-delivery-cards.tsx";

const DefaultHeaderBadge: ComponentType<NodeCardHeaderProps> = (props) => (
  <NodeCardHeaderBar
    data={props.data}
    nodeClass={props.nodeClass}
    locale={props.locale}
    color={props.color}
    tone={props.tone}
    diff={null}
    localizedStatusLabel={props.localizedStatusLabel}
    isCollapsed={props.isCollapsed}
    isBypassed={props.isBypassed}
    isManagementNode={props.isManagementNode}
    isWebSource={props.nodeClass === "resource" && props.data.sourceMode === "web"}
    isBrowserOperator={false}
    isDesktopOperator={false}
    isChamber={Boolean(props.data.isChamber)}
    classBadge={props.classBadge}
    showSection={() => true}
  />
);

function buildCardBodyForKind(kindId: NodeClassId): ComponentType<NodeCardBodyProps> {
  if (kindId === "media_image") {
    return function MediaImageSlot(props) {
      return (
        <MediaImageCardBody
          data={props.data}
          locale={props.locale}
          displayAttachments={props.displayAttachments}
          fullText={props.fullText}
          mediaLoadError={props.mediaLoadError}
          setMediaLoadError={props.setMediaLoadError}
          canInlineEdit={props.canInlineEdit}
          showSection={props.showSection}
          patchConfigInline={props.patchConfigInline}
          recordMediaPointerDown={props.recordMediaPointerDown}
          wasMediaPointerDrag={props.wasMediaPointerDrag}
        />
      );
    };
  }
  if (kindId === "media_video") {
    return function MediaVideoSlot(props) {
      return (
        <MediaVideoCardBody
          data={props.data}
          locale={props.locale}
          displayAttachments={props.displayAttachments}
          fullText={props.fullText}
          mediaLoadError={props.mediaLoadError}
          setMediaLoadError={props.setMediaLoadError}
          canInlineEdit={props.canInlineEdit}
          showSection={props.showSection}
          patchConfigInline={props.patchConfigInline}
          recordMediaPointerDown={props.recordMediaPointerDown}
          wasMediaPointerDrag={props.wasMediaPointerDrag}
        />
      );
    };
  }
  if (kindId === "collection") {
    return function CollectionSlot(props) {
      return (
        <CollectionNodeBody
          data={props.data}
          locale={props.locale}
          color={props.color}
          collectionKind={props.data.classCard?.collectionKind ?? "shelf"}
          collectionKindLabel={props.classBadge}
          collectionAuto={props.data.classCard?.collectionAuto === true}
          collectionPreviewFamily={props.data.classCard?.collectionPreviewFamily ?? "mixed"}
          collectionDisplayAttachments={props.displayAttachments}
          collectionDisplayMedia={props.displayAttachments.filter(
            (item) => item.kind === "image" || item.kind === "video" || item.kind === "audio",
          )}
          collectionDisplayFiles={props.displayAttachments.filter(
            (item) => item.kind === "text" || item.kind === "file",
          )}
          configuredCollectionUris={new Set((props.data.classCard?.collectionItems ?? []).map((i) => i.uri))}
          openCollectionEditor={() => dispatchOpenCollectionEditor(String(props.data.uid))}
          handleCollectionItemMouseDown={() => undefined}
          resetCollectionItemDraggable={() => undefined}
          startCollectionItemDrag={() => undefined}
          wasMediaPointerDrag={props.wasMediaPointerDrag}
        />
      );
    };
  }
  if (kindId === "bundle_ops" || kindId === "knowledge" || kindId === "verifier" || kindId === "gate") {
    return function SpecialistSlot(props) {
      return (
        <SpecialistControlSections
          data={props.data}
          nodeClass={kindId}
          locale={props.locale}
          handles={{ targets: [], sources: [] }}
          fullText={props.fullText}
          showSection={props.showSection}
          badgeSurface={props.badgeSurface}
          badgeInk={props.badgeInk}
          badgeBorderBase={props.badgeBorderBase}
          isBrowserOperator={false}
          isDesktopOperator={false}
          resolveMarkdownImageSrc={props.resolveMarkdownImageSrc}
          openMarkdownImage={props.openMarkdownImage}
        />
      );
    };
  }
  return function GenericSlot(props) {
    return (
      <DeliveryAndPreviewSections
        data={props.data}
        nodeClass={kindId}
        locale={props.locale}
        color={props.color}
        isMediaFrame={false}
        isWebSource={kindId === "resource" && props.data.sourceMode === "web"}
        isCollapsed={props.isCollapsed}
        isChamber={props.isChamber}
        canInlineEdit={props.canInlineEdit}
        canEditExposedControls={props.canEditExposedControls}
        hasVisibleExposedControls={props.hasVisibleExposedControls}
        visibleExposedControls={props.visibleExposedControls}
        hasExplicitCardSections={props.hasExplicitCardSections}
        showSection={props.showSection}
        badgeSurface={props.badgeSurface}
        badgeInk={props.badgeInk}
        badgeBorderBase={props.badgeBorderBase}
        attachments={props.attachments}
        displayAttachments={props.displayAttachments}
        boardPreviewUrl={props.boardPreviewUrl}
        fullText={props.fullText}
        rawNodeError={props.rawNodeError}
        nodeErrorSnippet={props.nodeErrorSnippet}
        nodeErrorTitle={props.nodeErrorTitle}
        scriptErrorDetail=""
        mediaLoadError={props.mediaLoadError}
        setMediaLoadError={props.setMediaLoadError}
        mediaRotation={props.mediaRotation}
        patchConfigInline={props.patchConfigInline}
        resolveMarkdownImageSrc={props.resolveMarkdownImageSrc}
        openMarkdownImage={props.openMarkdownImage}
        recordMediaPointerDown={props.recordMediaPointerDown}
        wasMediaPointerDrag={props.wasMediaPointerDrag}
        bodySummaryText={props.bodySummaryText}
        showGenericSummary={props.showGenericSummary}
        inputPortCount={props.data.ports?.inputs?.length ?? 0}
        outputPortCount={props.data.ports?.outputs?.length ?? 0}
      />
    );
  };
}

let hydrated = false;

/** Idempotently register all 15 concrete React view slots into `NODE_UNIT_REGISTRY`. */
export function ensureNodeUnitViewsRegistered(): void {
  if (hydrated) return;
  hydrated = true;
  for (const shared of SHARED_NODE_SPECS) {
    const kindId = shared.kindId as NodeClassId;
    registerNodeUnitView(kindId, {
      CardBody: buildCardBodyForKind(kindId),
      HeaderBadge: DefaultHeaderBadge,
    });
  }
}

ensureNodeUnitViewsRegistered();
