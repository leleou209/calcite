/**
 * @calcite/contract —— Wave 15 统一输入/输出端口契约工具（Port-as-Source-of-Truth）。
 *
 * 将历史上的 Edge-First 硬编码（pass / reject / error）收束到统一的 PortDef.role 语义：
 * - 一切流入节点的数据都是 InputPort（角色：required / optional / context / feedback）
 * - 一切流出节点的数据都是 OutputPort（角色：normal / reject / error / route / artifact）
 * - 连线 EdgeKind 与 conditionRoute 自动从输出端口 role 推导，100% 向后兼容旧图。
 */
import type { EdgeKind, NodePortsConfig, NodePrimitive, PortDataType, PortDef } from "./v2-types.ts";

/** 由输出端口推导连线的默认 EdgeKind（先认 role，兼容旧硬编码 id）。 */
export function edgeKindForOutputPort(port?: Pick<PortDef, "id" | "role"> | null): EdgeKind {
  if (!port) return "required";
  switch (port.role) {
    case "reject":
      return "reject";
    case "return":
      return "return";
    case "error":
      return "error";
    case "route":
      return "conditional";
    case "normal":
    case "artifact":
      return "required";
    default:
      break;
  }
  if (port.id === "reject") return "reject";
  if (port.id === "error") return "error";
  return "required";
}

/** 软类型兼容判断：any 与任意类型匹配；document 与 file/text 软兼容；跨类型返回提示而非硬阻断。 */
export function checkPortTypeCompatibility(
  sourceType: PortDataType = "any",
  targetType: PortDataType = "any",
): { compatible: boolean; softConvert?: string } {
  if (sourceType === "any" || targetType === "any" || sourceType === targetType) {
    return { compatible: true };
  }
  if ((sourceType === "document" || sourceType === "file") && (targetType === "text" || targetType === "file" || targetType === "document")) {
    return { compatible: true, softConvert: `${sourceType} → ${targetType}（自动解析/透传文本与附件）` };
  }
  if (sourceType === "json" && targetType === "text") {
    return { compatible: true, softConvert: "json → text（自动序列化为文本传入）" };
  }
  if (sourceType === "text" && targetType === "json") {
    return { compatible: true, softConvert: "text → json（运行时尝试解析 JSON）" };
  }
  return {
    compatible: false,
    softConvert: `${sourceType} → ${targetType}（跨模态连接，运行时将以附件/描述形式自动透传）`,
  };
}

/**
 * 各原语的权威默认端口表（当节点未自定义 config.ports 时使用，或作为 I/O 编辑器的初始模板）。
 * 注意：ID 保持与旧图 `in` / `required` / `pass` / `reject` / `error` 完全兼容！
 */
export function defaultPortsForPrimitive(
  primitive: NodePrimitive,
  opts?: { isBoard?: boolean; sourceMode?: string },
): Required<NodePortsConfig> {
  if (primitive === "source") {
    const outType: PortDataType = opts?.isBoard
      ? "image"
      : opts?.sourceMode === "media"
        ? "image"
        : opts?.sourceMode === "files"
          ? "document"
          : "text";
    return {
      inputs: [],
      outputs: [
        {
          id: "required",
          label: opts?.isBoard ? "画板图像与语义" : "素材输出",
          dataType: outType,
          role: "normal",
        },
      ],
    };
  }

  if (primitive === "sink") {
    return {
      inputs: [
        {
          id: "in",
          label: "交付输入",
          dataType: "any",
          role: "required",
          multiple: true,
        },
      ],
      outputs: [],
    };
  }

  if (primitive === "judge") {
    return {
      inputs: [
        {
          id: "in",
          label: "待审输入",
          dataType: "any",
          role: "required",
          multiple: true,
        },
      ],
      outputs: [
        { id: "pass", label: "通过 (PASS)", dataType: "text", role: "normal" },
        { id: "reject", label: "驳回打回 (REJECT)", dataType: "text", role: "reject" },
        { id: "error", label: "异常 (ERROR)", dataType: "text", role: "error" },
      ],
    };
  }

  if (primitive === "gate") {
    return {
      inputs: [
        { id: "in", label: "待确认输入", dataType: "any", role: "required", multiple: true },
      ],
      outputs: [
        { id: "required", label: "批准继续", dataType: "any", role: "normal" },
        { id: "reject", label: "人工打回", dataType: "text", role: "reject" },
      ],
    };
  }

  return {
    inputs: [
      { id: "in", label: "主输入", dataType: "any", role: "required", multiple: true },
    ],
    outputs: [
      { id: "required", label: "主输出", dataType: "text", role: "normal" },
      { id: "error", label: "异常 (ERROR)", dataType: "text", role: "error" },
    ],
  };
}
