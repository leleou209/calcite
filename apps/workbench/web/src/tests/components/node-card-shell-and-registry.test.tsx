// Explicitly import node-unit-views FIRST so NODE_UNIT_REGISTRY is genuinely hydrated!
import "../../units/node/node-unit-views.tsx";
import { fireEvent, render, screen } from "@testing-library/react";
import { ReactFlowProvider } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { NODE_UNIT_REGISTRY } from "../../units/node/node-unit-registry.ts";
import { NodeCardShell } from "../../units/node/NodeCardShell.tsx";
import type { CalciteFlowNodeData } from "../../units/node/node-card-types.ts";
import type { FlowCategory } from "../../lib/flow-graph.ts";
import type { NodeClassId, Primitive } from "../../types.ts";

function makeNodeData(overrides: Partial<CalciteFlowNodeData>): CalciteFlowNodeData {
  return {
    uid: "n_test",
    primitive: "worker",
    nodeClass: "agent",
    category: "worker",
    label: "测试节点",
    roleLabel: "工程师",
    model: "gpt-4o",
    rounds: 1,
    tools: 3,
    summary: "节点摘要内容",
    summaryFull: "节点摘要内容",
    attachments: [],
    runState: "ready",
    statusLabel: "就绪",
    diffState: "none",
    selected: false,
    archived: false,
    pinned: false,
    mode: "studio",
    resizable: true,
    customSized: false,
    showModel: true,
    shape: "card",
    orientation: 0,
    mediaRotation: 0,
    ...overrides,
  };
}

function parseCalcOffsetPx(topValue: string): number {
  const match = topValue.match(/calc\(50%\s*([+-])\s*(-?\d+(?:\.\d+)?)px\)/);
  if (!match) {
    throw new Error(`Unexpected handle top style: "${topValue}"`);
  }
  const sign = match[1] === "-" ? -1 : 1;
  return sign * Number(match[2]);
}

describe("NODE_UNIT_REGISTRY hydration & NodeCardShell DOM contracts", () => {
  it("hydrates EVERY registered NodeClassId with a non-noop CardBody and HeaderBadge", () => {
    expect(NODE_UNIT_REGISTRY.length).toBeGreaterThanOrEqual(15);

    for (const spec of NODE_UNIT_REGISTRY) {
      expect(typeof spec.CardBody).toBe("function");
      expect(spec.CardBody.name).not.toBe("DEFAULT_EMPTY_BODY");
      expect(spec.CardBody.name.length).toBeGreaterThan(0);
      expect(typeof spec.HeaderBadge).toBe("function");
    }
  });

  const classCases: Array<{
    name: string;
    nodeClass: NodeClassId;
    primitive: Primitive;
    category: FlowCategory;
    extra?: Partial<CalciteFlowNodeData>;
  }> = [
    {
      name: "resource (media frame image)",
      nodeClass: "resource",
      primitive: "source",
      category: "source",
      extra: {
        shape: "media",
        mediaPreviewKind: "image",
        mediaPreviewUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        attachments: [{ id: "att-1", kind: "image", uri: "demo/photo.png", name: "photo.png", mimeType: "image/png" }],
      },
    },
    {
      name: "resource (text)",
      nodeClass: "resource",
      primitive: "source",
      category: "source",
      extra: { sourceDefaultContent: "需求说明文档正文" },
    },
    {
      name: "script",
      nodeClass: "script",
      primitive: "script",
      category: "script",
      extra: { classCard: { scriptRuntime: "js" }, scriptCodePreview: "export default () => 42;" },
    },
    {
      name: "agent",
      nodeClass: "agent",
      primitive: "worker",
      category: "worker",
    },
    {
      name: "verifier",
      nodeClass: "verifier",
      primitive: "judge",
      category: "judge",
      extra: { classCard: { verifierMode: "ai_verify", acceptanceItems: ["单元测试全部通过"] } },
    },
    {
      name: "media_image",
      nodeClass: "media_image",
      primitive: "worker",
      category: "worker",
      extra: { classCard: { aspectRatio: "16:9", resolution: "1080p", mediaPrompt: "calcite mineral studio shot" } },
    },
    {
      name: "media_video",
      nodeClass: "media_video",
      primitive: "worker",
      category: "worker",
      extra: { classCard: { aspectRatio: "16:9", durationSec: 5, fps: 24, mediaPrompt: "slow orbital pan" } },
    },
    {
      name: "knowledge",
      nodeClass: "knowledge",
      primitive: "source",
      category: "source",
      extra: { classCard: { knowledgeKind: "rag", allowWriteBack: true, knowledgeItems: ["doc-a.md"] } },
    },
    {
      name: "gate",
      nodeClass: "gate",
      primitive: "gate",
      category: "gate",
      extra: { classCard: { gateOptions: ["批准", "打回"] } },
    },
    {
      name: "bundle_ops",
      nodeClass: "bundle_ops",
      primitive: "script",
      category: "script",
      extra: { classCard: { bundleMode: "pack", bundleChips: ["text", "image"] } },
    },
    {
      name: "delivery",
      nodeClass: "delivery",
      primitive: "sink",
      category: "sink",
      extra: { classCard: { writeFile: true, outputPath: "artifacts/report.md" } },
    },
    {
      name: "collection",
      nodeClass: "collection",
      primitive: "source",
      category: "source",
      extra: {
        classCard: {
          collectionKind: "album",
          collectionItems: [{ id: "c1", kind: "image", uri: "https://example.com/a.png", name: "a.png", mimeType: "image/png" }],
        },
      },
    },
    {
      name: "chamber",
      nodeClass: "chamber",
      primitive: "subgraph",
      category: "subgraph",
      extra: { isChamber: true, chamberInnerCount: 4 },
    },
    {
      name: "trigger",
      nodeClass: "trigger",
      primitive: "source",
      category: "source",
    },
    {
      name: "subgraph",
      nodeClass: "subgraph",
      primitive: "subgraph",
      category: "subgraph",
    },
    {
      name: "wiring",
      nodeClass: "wiring",
      primitive: "script",
      category: "script",
    },
  ];

  it.each(classCases)("renders $name cleanly in BOTH expanded and collapsed modes", ({ nodeClass, primitive, category, extra }) => {
    const uid = `n_${nodeClass}_${extra?.shape ?? "card"}`;
    const onToggleCollapse = vi.fn();

    const expandedData = makeNodeData({
      uid,
      nodeClass,
      primitive,
      category,
      label: `Node ${nodeClass}`,
      collapsed: false,
      onToggleCollapse,
      ...extra,
    });

    const { rerender } = render(
      <ReactFlowProvider>
        <NodeCardShell id={uid} data={expandedData} />
      </ReactFlowProvider>,
    );

    const cardExpanded = screen.getByTestId(`flow-node-${uid}`);
    expect(cardExpanded).toHaveAttribute("data-node-class", nodeClass);
    expect(cardExpanded).not.toHaveAttribute("data-collapsed");

    const collapsedData = makeNodeData({
      ...expandedData,
      collapsed: true,
    });
    rerender(
      <ReactFlowProvider>
        <NodeCardShell id={uid} data={collapsedData} />
      </ReactFlowProvider>,
    );

    const cardCollapsed = screen.getByTestId(`flow-node-${uid}`);
    expect(cardCollapsed).toHaveAttribute("data-collapsed", "true");
    expect(screen.getByTestId(`flow-node-collapsed-pill-${uid}`)).toBeInTheDocument();
  });

  it("keeps shape='media' image node header, collapse button, 14px borderRadius, and badge identical across expanded & collapsed", () => {
    const onToggleCollapse = vi.fn();
    const uid = "n_img_media";
    const baseData = makeNodeData({
      uid,
      primitive: "source",
      nodeClass: "resource",
      category: "source",
      label: "主视觉参考图",
      shape: "media",
      mediaPreviewKind: "image",
      mediaPreviewUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      attachments: [{ id: "att-img", kind: "image", uri: "demo/hero.png", name: "hero.png", mimeType: "image/png" }],
      onToggleCollapse,
    });

    const { rerender } = render(
      <ReactFlowProvider>
        <NodeCardShell id={uid} data={{ ...baseData, collapsed: false }} />
      </ReactFlowProvider>,
    );

    const expandedCard = screen.getByTestId(`flow-node-${uid}`);
    const expandedCollapseBtn = screen.getByTestId(`flow-node-collapse-${uid}`);
    const expandedHeader = expandedCollapseBtn.closest(".calcite-node-header");
    const expandedBadge = screen.getByTestId(`flow-node-class-badge-${uid}`);

    expect(expandedHeader).not.toBeNull();
    expect(expandedCard.style.borderRadius).toBe("14px");
    expect(expandedBadge.textContent).toBe("图片素材");

    fireEvent.click(expandedCollapseBtn);
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);

    rerender(
      <ReactFlowProvider>
        <NodeCardShell id={uid} data={{ ...baseData, collapsed: true }} />
      </ReactFlowProvider>,
    );

    const collapsedCard = screen.getByTestId(`flow-node-${uid}`);
    const collapsedCollapseBtn = screen.getByTestId(`flow-node-collapse-${uid}`);
    const collapsedHeader = collapsedCollapseBtn.closest(".calcite-node-header");
    const collapsedBadge = screen.getByTestId(`flow-node-class-badge-${uid}`);

    expect(collapsedHeader).not.toBeNull();
    expect(collapsedCard.style.borderRadius).toBe("14px");
    expect(collapsedBadge.textContent).toBe("图片素材");

    fireEvent.click(collapsedCollapseBtn);
    expect(onToggleCollapse).toHaveBeenCalledTimes(2);
  });

  it("spaces collapsed multi-port handles by >= 16px vertically so sibling handles never overlap", () => {
    const uid = "n_multiport_collapsed";
    const data = makeNodeData({
      uid,
      primitive: "script",
      nodeClass: "script",
      category: "script",
      label: "多端口脚本",
      collapsed: true,
      ports: {
        inputs: [
          { id: "in_a", label: "输入 A", dataType: "text" },
          { id: "in_b", label: "输入 B", dataType: "json" },
          { id: "in_c", label: "输入 C", dataType: "image" },
        ],
        outputs: [
          { id: "out_x", label: "输出 X", dataType: "text" },
          { id: "out_y", label: "输出 Y", dataType: "json" },
          { id: "out_z", label: "输出 Z", dataType: "file" },
        ],
      },
    });

    const { container } = render(
      <ReactFlowProvider>
        <NodeCardShell id={uid} data={data} />
      </ReactFlowProvider>,
    );

    const targetHandles = Array.from(container.querySelectorAll<HTMLElement>(".calcite-port-target"));
    const sourceHandles = Array.from(container.querySelectorAll<HTMLElement>(".calcite-port-source"));

    expect(targetHandles.length).toBe(3);
    expect(sourceHandles.length).toBe(3);

    for (const group of [targetHandles, sourceHandles]) {
      const offsets = group.map((el) => parseCalcOffsetPx(el.style.top)).sort((a, b) => a - b);
      for (let i = 1; i < offsets.length; i += 1) {
        const delta = offsets[i]! - offsets[i - 1]!;
        expect(delta).toBeGreaterThanOrEqual(16);
      }
    }
  });
});
