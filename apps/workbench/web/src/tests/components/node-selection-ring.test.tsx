import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeSelectionRing } from "../../units/node/NodeSelectionRing.tsx";
import { CANVAS_CSS } from "../../units/canvas/view/canvas-style-css.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SELECTION_RING_CSS = readFileSync(
  path.resolve(__dirname, "../../styles/04e-selection-ring.css"),
  "utf8",
);

afterEach(() => {
  cleanup();
});

describe("NodeSelectionRing & softened selection chrome", () => {
  it("renders a pointer-events-none animated dashed rect ring for card nodes", () => {
    const { getByTestId } = render(
      <NodeSelectionRing shape="card" borderRadius={12} />,
    );
    const ring = getByTestId("node-selection-ring");
    expect(ring.getAttribute("aria-hidden")).toBe("true");
    expect(ring.getAttribute("data-ring-shape")).toBe("card");
    const rect = ring.querySelector("rect.calcite-selection-ring-dash");
    expect(rect).not.toBeNull();
    expect(rect?.getAttribute("rx")).toBe("20");
    expect(ring.querySelector("ellipse")).toBeNull();
  });

  it("renders an animated dashed ellipse ring for circular and elliptical nodes", () => {
    const { getByTestId } = render(
      <NodeSelectionRing shape="circle" borderRadius={999} accentColor="#7C3AED" />,
    );
    const ring = getByTestId("node-selection-ring");
    expect(ring.style.getPropertyValue("--selection-ring-accent")).toBe("#7C3AED");
    const ellipse = ring.querySelector("ellipse.calcite-selection-ring-dash");
    expect(ellipse).not.toBeNull();
    expect(ring.querySelector("rect")).toBeNull();
  });

  it("softens NodeResizer lines to hover-only and respects reduced-motion / fx-halo / large-graph degrade", () => {
    // NodeResizer solid yellow wall is gone at rest; revealed gently on hover
    expect(CANVAS_CSS).toContain("opacity: 0;");
    expect(CANVAS_CSS).not.toContain("background: #EAB308");
    expect(CANVAS_CSS).toContain("border-radius: 999px !important;");

    // Orbit animation + accessibility / soft-fx / large-graph degrade rules
    expect(SELECTION_RING_CSS).toContain("@keyframes calcite-selection-ring-orbit");
    expect(SELECTION_RING_CSS).toContain("prefers-reduced-motion: reduce");
    expect(SELECTION_RING_CSS).toContain('[data-fx-motion="reduced"]');
    expect(SELECTION_RING_CSS).toContain('[data-fx-halo="off"]');
    expect(SELECTION_RING_CSS).toContain('[data-fx-large-degrade="true"]');
    expect(SELECTION_RING_CSS).not.toMatch(/#(?:fff|ffffff|000|000000)\b/i);
  });
});
