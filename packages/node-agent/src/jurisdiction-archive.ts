/**
 * 组织记忆与辖区档案默认模板（第三阶段）。
 *
 * 三层信息职责边界：
 * - 运行时数据库（governance/commits.jsonl）：订单状态、执行结果、审批状态、多轮交流与工作日志；
 * - 辖区文件柜（VaultCabinet）：项目目标与总体规划、工作计划、分析、决策依据、待解决问题、交接文档；
 * - 知识图书馆（GlobalKnowledgeLibrary / 全局 Vault）：可跨项目复用的经验与方法。
 *
 * 目录与文档模板完全可选，指挥官可按实际需要调整，不强制每个节点建立全套文档。
 */
import type { VaultCabinet, VaultPort } from "@calcite/contract";
import { registerVaultTemplate } from "./knowledge-domain/vault-template-registry.ts";

export type JurisdictionArchiveKind = "headquarters" | "jurisdiction";

export interface JurisdictionDocTemplate {
  filename: string;
  title: string;
  stub: string;
}

export const JURISDICTION_ARCHIVE_TEMPLATES: Readonly<Record<JurisdictionArchiveKind, readonly JurisdictionDocTemplate[]>> = {
  headquarters: [
    {
      filename: "项目目标与总体规划.md",
      title: "项目目标与总体规划",
      stub: "# 项目目标与总体规划\n\n## 最终目标\n\n## 阶段划分与里程碑\n",
    },
    {
      filename: "重要决策.md",
      title: "重要决策",
      stub: "# 重要决策\n\n> 记录关键架构、范围与取舍决定及其原因。\n",
    },
    {
      filename: "当前进展.md",
      title: "当前进展",
      stub: "# 当前进展\n\n## 活跃辖区与风险\n",
    },
    {
      filename: "交付记录.md",
      title: "交付记录",
      stub: "# 交付记录\n\n> 记录阶段性交付与最终验收结论。\n",
    },
  ],
  jurisdiction: [
    {
      filename: "工作计划.md",
      title: "工作计划",
      stub: "# 工作计划\n\n## 当前目标与分工\n",
    },
    {
      filename: "开发日志.md",
      title: "开发日志",
      stub: "# 开发日志\n\n> 按时间记录关键实现、验证与交接事项。\n",
    },
    {
      filename: "待解决问题.md",
      title: "待解决问题",
      stub: "# 待解决问题\n\n> 记录技术冲突、依赖缺口与待上级确认事项。\n",
    },
    {
      filename: "技术经验.md",
      title: "技术经验",
      stub: "# 技术经验\n\n> 沉淀本辖区可复用结论；成熟后可提炼至知识图书馆。\n",
    },
  ],
};

export interface InitJurisdictionCabinetInput {
  folder: string;
  title: string;
  kind: JurisdictionArchiveKind;
  category?: string;
  graphId?: string;
  summary?: string;
  /** 默认仅建柜不强制铺满全套文档；传入 true 时按模板生成缺失文档骨架，已有文档不覆盖。 */
  seedDefaultDocs?: boolean;
  updatedBy?: string;
}

export interface InitJurisdictionCabinetResult {
  cabinet: VaultCabinet;
  folder: string;
  createdDocs: string[];
  existingDocs: string[];
}

/**
 * 幂等初始化一个总指挥部或辖区文件柜；已有文件柜直接复用，已有文档绝不覆盖。
 */
export function initJurisdictionCabinet(
  vault: VaultPort,
  input: InitJurisdictionCabinetInput,
): InitJurisdictionCabinetResult {
  const folder = input.folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!folder) throw new Error("辖区文件柜目录不能为空");
  const title = input.title.trim();
  if (!title) throw new Error("辖区文件柜标题不能为空");

  const mk = vault.mkdir(folder, {
    title,
    category: input.category ?? (input.kind === "headquarters" ? "总指挥部档案" : "辖区档案"),
    ...(input.graphId ? { graphId: input.graphId } : {}),
    summary: input.summary ?? (
      input.kind === "headquarters"
        ? "总指挥部组织记忆：目标、总体规划、重要决策、进展与交付记录"
        : `${title}组织记忆：工作计划、开发日志、待解决问题与技术经验`
    ),
  });
  if (!mk.cabinet) throw new Error(`未能创建辖区文件柜：${folder}`);

  const createdDocs: string[] = [];
  const existingDocs: string[] = [];
  if (input.seedDefaultDocs) {
    const templates = JURISDICTION_ARCHIVE_TEMPLATES[input.kind];
    for (const doc of templates) {
      const docPath = `${mk.folder}/${doc.filename}`;
      if (vault.read(docPath, { recordHit: false })) {
        existingDocs.push(docPath);
        continue;
      }
      vault.write({
        path: docPath,
        content: doc.stub,
        format: "md",
        tier: "active",
        summary: `初始化${doc.title}`,
        ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
      });
      createdDocs.push(docPath);
    }
  }
  return { cabinet: mk.cabinet, folder: mk.folder, createdDocs, existingDocs };
}

// U13 → U09 正向注册：向 VaultTemplateRegistry 注册总指挥部与辖区档案模板。
for (const kind of ["headquarters", "jurisdiction"] as const) {
  registerVaultTemplate({
    id: kind,
    defaultCategory: kind === "headquarters" ? "总指挥部档案" : "辖区档案",
    defaultSummary:
      kind === "headquarters"
        ? () => "总指挥部组织记忆：目标、总体规划、重要决策、进展与交付记录"
        : (title) => `${title}组织记忆：工作计划、开发日志、待解决问题与技术经验`,
    docs: JURISDICTION_ARCHIVE_TEMPLATES[kind],
  });
}
