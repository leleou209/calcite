/**
 * 全局媒体放大预览（画布图片 / 产物画廊 / Inspector 缩略图共用）。
 *
 * 资源库已有自己的 lightbox；这里给“节点内的图片/视频”补上统一交互：
 * - 单击：fixed 全屏遮罩放大，Esc / 点击背景关闭；
 * - 双击或遮罩内「打开编辑器」：广播 `calcite:open-editor`，复用 App 的节点编辑器；
 * - 命令式挂到 document.body，避免 React Flow 缩放/裁切影响 fixed 定位。
 */

export interface MediaPreviewInput {
  src: string | null | undefined;
  title?: string;
  kind?: "image" | "video";
  nodeUid?: string;
}

/** 打开图片工作室 / 视频播放器（WorkbenchEditorModal 的 image/video 标签），而不是节点提示词编辑器。 */
export function openMediaEditor(input: MediaPreviewInput): void {
  const src = String(input.src ?? "").trim();
  if (!src) return;
  window.dispatchEvent(
    new CustomEvent("calcite:open-media", {
      detail: {
        src,
        title: input.title || (input.kind === "video" ? "视频预览" : "图片预览"),
        kind: input.kind === "video" ? "video" : "image",
      },
    }),
  );
}

const OVERLAY_ID = "calcite-media-preview-overlay";
let escHandler: ((event: KeyboardEvent) => void) | null = null;

function removeOverlay(): void {
  document.getElementById(OVERLAY_ID)?.remove();
  if (escHandler) {
    window.removeEventListener("keydown", escHandler);
    escHandler = null;
  }
}

export function openMediaLightbox(input: MediaPreviewInput): void {
  const src = String(input.src ?? "").trim();
  if (!src) return;
  removeOverlay();

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", input.title || "媒体预览");
  overlay.setAttribute("data-testid", "calcite-media-lightbox");
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    zIndex: "9999",
    background: "rgba(15, 16, 20, 0.82)",
    backdropFilter: "blur(3px)",
    display: "grid",
    placeItems: "center",
    padding: "28px",
  });

  const panel = document.createElement("div");
  Object.assign(panel.style, {
    position: "relative",
    maxWidth: "94vw",
    maxHeight: "90vh",
    display: "grid",
    gridTemplateRows: "auto minmax(0, 1fr) auto",
    gap: "10px",
    background: "#111114",
    color: "#F5F2E9",
    border: "1px solid rgba(255,255,255,0.14)",
    borderRadius: "14px",
    padding: "12px",
    boxShadow: "0 30px 80px rgba(0,0,0,0.55)",
  });

  const header = document.createElement("div");
  Object.assign(header.style, {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    fontWeight: "700",
    fontSize: "12.5px",
  });
  const title = document.createElement("span");
  title.textContent = input.title || (input.kind === "video" ? "视频预览" : "图片预览");
  title.style.overflow = "hidden";
  title.style.textOverflow = "ellipsis";
  title.style.whiteSpace = "nowrap";
  header.appendChild(title);

  const actions = document.createElement("div");
  Object.assign(actions.style, { display: "inline-flex", gap: "6px", flex: "none" });
  let content: HTMLElement | null = null;
  let bodyEl: HTMLElement | null = null;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let dragX = 0;
  let dragY = 0;
  const zoomReadout = document.createElement("button");
  zoomReadout.type = "button";
  zoomReadout.textContent = "100%";
  zoomReadout.setAttribute("data-testid", "media-lightbox-zoom");
  zoomReadout.title = "重置缩放";
  const smallButtonStyle: Partial<CSSStyleDeclaration> = {
    border: "1px solid rgba(255,255,255,0.22)",
    background: "rgba(255,255,255,0.08)",
    color: "#F5F2E9",
    borderRadius: "7px",
    padding: "4px 8px",
    cursor: "pointer",
    minWidth: "34px",
  };
  Object.assign(zoomReadout.style, smallButtonStyle, { minWidth: "52px", fontWeight: "700" });
  const applyTransform = (): void => {
    if (!content) return;
    content.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    content.style.transformOrigin = "center center";
    zoomReadout.textContent = `${Math.round(scale * 100)}%`;
    if (bodyEl) bodyEl.style.cursor = scale > 1 ? (dragging ? "grabbing" : "grab") : "default";
  };
  const zoomBy = (factor: number): void => {
    scale = Math.max(0.25, Math.min(8, scale * factor));
    if (scale <= 1) {
      tx = 0;
      ty = 0;
    }
    applyTransform();
  };
  const resetZoom = (): void => {
    scale = 1;
    tx = 0;
    ty = 0;
    applyTransform();
  };
  zoomReadout.addEventListener("click", resetZoom);
  const zoomOut = document.createElement("button");
  zoomOut.type = "button";
  zoomOut.textContent = "−";
  zoomOut.title = "缩小";
  Object.assign(zoomOut.style, smallButtonStyle);
  zoomOut.addEventListener("click", () => zoomBy(0.85));
  const zoomIn = document.createElement("button");
  zoomIn.type = "button";
  zoomIn.textContent = "+";
  zoomIn.title = "放大";
  Object.assign(zoomIn.style, smallButtonStyle);
  zoomIn.addEventListener("click", () => zoomBy(1.18));
  actions.append(zoomOut, zoomReadout, zoomIn);
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "关闭";
  close.setAttribute("aria-label", "关闭预览");
  Object.assign(close.style, {
    border: "1px solid rgba(255,255,255,0.22)",
    background: "rgba(255,255,255,0.08)",
    color: "#F5F2E9",
    borderRadius: "7px",
    padding: "4px 9px",
    cursor: "pointer",
  });
  close.addEventListener("click", removeOverlay);
  actions.appendChild(close);
  if (input.nodeUid) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "打开编辑器";
    Object.assign(edit.style, {
      border: "1px solid rgba(255,255,255,0.22)",
      background: "#F5F2E9",
      color: "#17171A",
      borderRadius: "7px",
      padding: "4px 9px",
      fontWeight: "700",
      cursor: "pointer",
    });
    edit.addEventListener("click", () => {
      removeOverlay();
      openMediaEditor({ src, title: input.title, kind: input.kind === "video" ? "video" : "image" });
    });
    actions.appendChild(edit);
  }
  header.appendChild(actions);
  panel.appendChild(header);

  const body = document.createElement("div");
  bodyEl = body;
  body.setAttribute("data-testid", "media-lightbox-stage");
  Object.assign(body.style, {
    minWidth: "min(72vw, 1040px)",
    minHeight: "min(52vh, 620px)",
    maxWidth: "92vw",
    maxHeight: "78vh",
    display: "grid",
    placeItems: "center",
    overflow: "hidden",
    borderRadius: "10px",
    background: "#0B0B0E",
  });
  if (input.kind === "video") {
    const video = document.createElement("video");
    video.src = src;
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    Object.assign(video.style, { maxWidth: "100%", maxHeight: "78vh", display: "block", userSelect: "none" });
    content = video;
    body.appendChild(video);
  } else {
    const image = document.createElement("img");
    image.src = src;
    image.alt = input.title || "媒体预览";
    Object.assign(image.style, {
      maxWidth: "100%",
      maxHeight: "78vh",
      objectFit: "contain",
      display: "block",
      userSelect: "none",
    });
    image.draggable = false;
    content = image;
    body.appendChild(image);
  }
  panel.appendChild(body);

  body.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      zoomBy(event.deltaY < 0 ? 1.1 : 0.9);
    },
    { passive: false },
  );
  body.addEventListener("pointerdown", (event) => {
    if (!content || scale <= 1 || event.button !== 0) return;
    dragging = true;
    dragX = event.clientX;
    dragY = event.clientY;
    body.setPointerCapture?.(event.pointerId);
    applyTransform();
  });
  body.addEventListener("pointermove", (event) => {
    if (!dragging || !content) return;
    tx += event.clientX - dragX;
    ty += event.clientY - dragY;
    dragX = event.clientX;
    dragY = event.clientY;
    applyTransform();
  });
  const endDrag = (): void => {
    if (!dragging) return;
    dragging = false;
    applyTransform();
  };
  body.addEventListener("pointerup", endDrag);
  body.addEventListener("pointercancel", endDrag);
  applyTransform();

  const footer = document.createElement("div");
  footer.textContent =
    input.kind === "video"
      ? "滚轮缩放 · 放大后拖拽平移 · 单击背景关闭"
      : "滚轮缩放 · 放大后拖拽平移 · 单击背景关闭";
  Object.assign(footer.style, { fontSize: "10.5px", opacity: "0.62", textAlign: "right" });
  panel.appendChild(footer);

  overlay.appendChild(panel);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) removeOverlay();
  });
  escHandler = (event) => {
    if (event.key === "Escape") removeOverlay();
  };
  window.addEventListener("keydown", escHandler);
  document.body.appendChild(overlay);
}