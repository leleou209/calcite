import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NumberTicker } from "../../ui-kit/motion/NumberTicker.tsx";
import { ThinkingLoader } from "../../ui-kit/motion/ThinkingLoader.tsx";
import {
  LiquidSegmentedControl,
  type LiquidSegmentOption,
} from "../../ui-kit/motion/LiquidSegmentedControl.tsx";
import { ShimmerSkeleton, ShimmerText } from "../../ui-kit/motion/ShimmerLoader.tsx";
import { StatusBadge } from "../../ui-kit/motion/StatusBadge.tsx";

const DIGIT_REEL_PATTERN = /0\s*1\s*2\s*3\s*4\s*5\s*6\s*7\s*8\s*9\s*0/;

afterEach(() => {
  vi.useRealTimers();
  delete document.documentElement.dataset.fxMotion;
});

describe("NumberTicker", () => {
  it("renders settled formatted text with zero 11-cell digit reel pollution", () => {
    render(
      <div>
        <NumberTicker value={42} suffix=" ms" locale="en-US" data-testid="nt-latency" />
        <NumberTicker
          value={1234.5}
          prefix="$"
          locale="en-US"
          format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
          data-testid="nt-currency"
        />
        <NumberTicker value={Number.NaN} locale="en-US" data-testid="nt-nan" />
      </div>,
    );

    const latencyEl = screen.getByTestId("nt-latency");
    expect(latencyEl.textContent).toBe("42 ms");
    expect(latencyEl.textContent).not.toMatch(DIGIT_REEL_PATTERN);
    expect(latencyEl.querySelectorAll(".calcite-nt__cell")).toHaveLength(0);

    const currencyEl = screen.getByTestId("nt-currency");
    expect(currencyEl.textContent).toBe("$1,234.50");
    expect(currencyEl.textContent).not.toMatch(DIGIT_REEL_PATTERN);
    expect(currencyEl.querySelectorAll(".calcite-nt__cell")).toHaveLength(0);

    const nanEl = screen.getByTestId("nt-nan");
    expect(nanEl.textContent).toBe("–");
    expect(nanEl.querySelectorAll(".calcite-nt__cell")).toHaveLength(0);
  });

  it("transitions from 10 -> 42 over rAF and settles back to clean DOM with zero residual reel", () => {
    vi.useFakeTimers();
    let now = 1000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    const flushRaf = (advanceMs: number) => {
      now += advanceMs;
      const pending = [...rafCallbacks.entries()];
      rafCallbacks.clear();
      for (const [, cb] of pending) cb(now);
    };

    const { rerender } = render(<NumberTicker value={10} duration={200} data-testid="nt-roll" />);
    const el = screen.getByTestId("nt-roll");
    expect(el.textContent).toBe("10");
    expect(el.querySelectorAll(".calcite-nt__cell")).toHaveLength(0);

    // Trigger value change 10 -> 42: enters rolling state briefly
    rerender(<NumberTicker value={42} duration={200} data-testid="nt-roll" />);
    expect(el.querySelector(".calcite-nt__sr")?.textContent).toBe("42");

    // Step mid-roll then complete roll
    act(() => {
      flushRaf(100);
    });
    act(() => {
      flushRaf(150);
    });

    // After settling, 11-cell reel is unmounted and textContent is exact "42"
    expect(el.textContent).toBe("42");
    expect(el.textContent).not.toMatch(DIGIT_REEL_PATTERN);
    expect(el.querySelectorAll(".calcite-nt__cell")).toHaveLength(0);
    expect(el.querySelector(".calcite-nt__settled")).not.toBeNull();

    perfSpy.mockRestore();
    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it("respects [data-fx-motion='reduced'] by snapping immediately without mounting rolling reel", () => {
    document.documentElement.dataset.fxMotion = "reduced";
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");

    const { rerender } = render(<NumberTicker value={10} duration={420} data-testid="nt-reduced" />);
    const el = screen.getByTestId("nt-reduced");
    expect(el.textContent).toBe("10");

    rerender(<NumberTicker value={42} duration={420} data-testid="nt-reduced" />);
    expect(el.textContent).toBe("42");
    expect(el.querySelectorAll(".calcite-nt__cell")).toHaveLength(0);
    expect(el.querySelector(".calcite-nt__track")).toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();

    rafSpy.mockRestore();
  });
});

describe("ThinkingLoader", () => {
  it("mounts cleanly in StrictMode with zero render-phase setState warnings, advances phases, finishes, and cleans up interval", () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");

    const phases = ["分析意图", "检索上下文", "生成方案"];
    const { rerender, unmount } = render(
      <StrictMode>
        <ThinkingLoader phases={phases} interval={500} locale="zh-CN" data-testid="tl-pill" />
      </StrictMode>,
    );

    const root = screen.getByTestId("tl-pill");
    expect(root).toHaveAttribute("role", "status");
    expect(root).not.toHaveAttribute("data-done");
    expect(root.querySelector(".calcite-tl__label:not([aria-hidden='true'])")?.textContent).toBe("分析意图");

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(root.querySelector(".calcite-tl__label:not([aria-hidden='true'])")?.textContent).toBe("检索上下文");

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(root.querySelector(".calcite-tl__label:not([aria-hidden='true'])")?.textContent).toBe("生成方案");

    // Switch to done=true: checkmark SVG present, data-done set, localized elapsed label shown
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    rerender(
      <StrictMode>
        <ThinkingLoader phases={phases} interval={500} done={true} locale="zh-CN" data-testid="tl-pill" />
      </StrictMode>,
    );
    expect(root).toHaveAttribute("data-done", "true");
    expect(root.querySelector(".calcite-tl__check")).not.toBeNull();
    expect(root.querySelector(".calcite-tl__label:not([aria-hidden='true'])")?.textContent).toMatch(/^已思考 \d+秒$/);

    // Verify en-US done label formatting as well
    rerender(
      <StrictMode>
        <ThinkingLoader phases={phases} interval={500} done={true} locale="en-US" data-testid="tl-pill" />
      </StrictMode>,
    );
    expect(root.querySelector(".calcite-tl__label:not([aria-hidden='true'])")?.textContent).toMatch(/^Thought for \d+s$/);

    // Unmount and verify setInterval cleanup occurred and zero React StrictMode warnings
    const clearsBeforeUnmount = clearIntervalSpy.mock.calls.length;
    unmount();
    expect(clearsBeforeUnmount).toBeGreaterThan(0);

    const reactWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === "string" && /Cannot update a component|setState|StrictMode/i.test(arg)),
    );
    expect(reactWarnings).toHaveLength(0);

    errorSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it("clears active interval immediately when unmounted while still running", () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(window, "clearInterval");

    const { unmount } = render(
      <ThinkingLoader phases={["Step 1", "Step 2"]} interval={400} data-testid="tl-cleanup" />,
    );
    const before = clearSpy.mock.calls.length;
    unmount();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(before);
    expect(vi.getTimerCount()).toBe(0);

    clearSpy.mockRestore();
  });

  it("swaps labels cleanly under prefers-reduced-motion: reduce with zero .calcite-tl__label--out double-printed text", () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const { unmount } = render(
        <ThinkingLoader phases={["Thinking", "Searching context", "Writing response"]} interval={400} locale="en-US" data-testid="tl-reduced" />,
      );
      const root = screen.getByTestId("tl-reduced");
      expect(root.textContent).toBe("Thinking");
      expect(root.querySelectorAll(".calcite-tl__label--out")).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(root.textContent).toBe("Searching context");
      expect(root.querySelectorAll(".calcite-tl__label")).toHaveLength(1);
      expect(root.querySelectorAll(".calcite-tl__label--out")).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(root.textContent).toBe("Writing response");
      expect(root.querySelectorAll(".calcite-tl__label--out")).toHaveLength(0);

      unmount();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

describe("LiquidSegmentedControl", () => {
  const options: LiquidSegmentOption<string>[] = [
    { value: "overview", label: "总览", count: 12, testId: "dkh-tab-overview" },
    { value: "vault", label: "资料库", count: 5, testId: "dkh-tab-vault" },
    { value: "archived", label: "已归档", disabled: true, testId: "dkh-tab-archived" },
    { value: "tables", label: "协同表", count: 3, testId: "dkh-tab-tables" },
  ];

  it("renders option testids + count badges, invokes onChange on click, and skips disabled options on keyboard nav", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <LiquidSegmentedControl
        options={options}
        defaultValue="overview"
        onChange={onChange}
        kind="tabs"
        aria-label="数据知识中心"
        data-testid="dkh-tabs"
      />,
    );

    const overviewBtn = screen.getByTestId("dkh-tab-overview");
    const vaultBtn = screen.getByTestId("dkh-tab-vault");
    const archivedBtn = screen.getByTestId("dkh-tab-archived");
    const tablesBtn = screen.getByTestId("dkh-tab-tables");

    expect(overviewBtn).toHaveAttribute("aria-selected", "true");
    expect(overviewBtn.querySelector(".calcite-seg__count")?.textContent).toBe("12");
    expect(vaultBtn.querySelector(".calcite-seg__count")?.textContent).toBe("5");
    expect(archivedBtn).toBeDisabled();

    // Click calls onChange
    await user.click(vaultBtn);
    expect(onChange).toHaveBeenLastCalledWith("vault");
    expect(vaultBtn).toHaveAttribute("aria-selected", "true");

    // ArrowRight from "vault" skips disabled "archived" -> lands on "tables"
    const track = screen.getByRole("tablist");
    fireEvent.keyDown(track, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("tables");
    expect(tablesBtn).toHaveAttribute("aria-selected", "true");

    // ArrowLeft from "tables" skips disabled "archived" -> lands on "vault"
    fireEvent.keyDown(track, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("vault");

    // Home -> first enabled ("overview"), End -> last enabled ("tables")
    fireEvent.keyDown(track, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("overview");
    fireEvent.keyDown(track, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("tables");
  });
});

describe("ShimmerSkeleton, ShimmerText, StatusBadge", () => {
  it("renders ShimmerSkeleton and ShimmerText with expected dimensions and animation duration", () => {
    render(
      <div>
        <ShimmerSkeleton width={40} circle data-testid="skel-avatar" />
        <ShimmerSkeleton width="80%" height={14} radius={8} data-testid="skel-line" />
        <ShimmerText duration={3.5} data-testid="shimmer-label">
          正在分析节点依赖…
        </ShimmerText>
      </div>,
    );

    const avatar = screen.getByTestId("skel-avatar");
    expect(avatar).toHaveAttribute("aria-hidden", "true");
    expect(avatar.style.width).toBe("40px");
    expect(avatar.style.height).toBe("40px");
    expect(avatar.style.borderRadius).toBe("50%");

    const line = screen.getByTestId("skel-line");
    expect(line.style.width).toBe("80%");
    expect(line.style.height).toBe("14px");
    expect(line.style.borderRadius).toBe("8px");

    const text = screen.getByTestId("shimmer-label");
    expect(text).toHaveTextContent("正在分析节点依赖…");
    expect(text.style.getPropertyValue("--calcite-shm-text-dur")).toBe("3.5s");
  });

  it("renders StatusBadge semantic tones, live radar pulse dot, count overflow 99+, and returns null when empty", () => {
    const { container } = render(
      <div>
        <StatusBadge tone="success" size="md" live data-testid="bdg-live">
          运行中
        </StatusBadge>
        <StatusBadge tone="danger" count={142} data-testid="bdg-overflow" />
        <StatusBadge tone="info" count={7} max={5} data-testid="bdg-custom-max" />
        <StatusBadge tone="neutral" data-testid="bdg-empty" />
      </div>,
    );

    const liveBadge = screen.getByTestId("bdg-live");
    expect(liveBadge).toHaveAttribute("data-tone", "success");
    expect(liveBadge).toHaveAttribute("data-size", "md");
    expect(liveBadge).toHaveAttribute("data-lead", "dot");
    expect(liveBadge.querySelector(".calcite-bdg__dot")).toHaveAttribute("data-live", "");
    expect(liveBadge.querySelector(".calcite-bdg__label")?.textContent).toBe("运行中");

    const overflowBadge = screen.getByTestId("bdg-overflow");
    expect(overflowBadge).toHaveAttribute("data-tone", "danger");
    expect(overflowBadge).toHaveAttribute("data-count", "");
    expect(overflowBadge.textContent).toBe("99+");

    const customMaxBadge = screen.getByTestId("bdg-custom-max");
    expect(customMaxBadge.textContent).toBe("5+");

    expect(container.querySelector('[data-testid="bdg-empty"]')).toBeNull();
  });
});
