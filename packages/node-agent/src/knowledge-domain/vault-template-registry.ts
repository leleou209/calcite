/**
 * @calcite/node-agent —— Vault 文件柜模板注册表（U09 内部解耦）。
 *
 * 消除 U09 (`vault-store.ts`) → U13 (`jurisdiction-archive.ts`) 逆向导入（AG-05）。
 * 内置纯数据结构默认模板兜底，U13 在加载时可按需覆写/注册辖区模板。
 */
import type { VaultCabinet, VaultCabinetInput, VaultPort } from "@calcite/contract";

export interface VaultTemplateDoc {
  filename: string;
  title: string;
  stub: string;
}

export interface VaultCabinetTemplate {
  id: string;
  defaultCategory: string;
  defaultSummary: (title: string) => string;
  docs: readonly VaultTemplateDoc[];
}

export interface ApplyVaultTemplateInput {
  folder: string;
  title: string;
  templateId: string;
  category?: string;
  graphId?: string;
  summary?: string;
  seedDefaultDocs?: boolean;
  updatedBy?: string;
}

export interface ApplyVaultTemplateResult {
  cabinet: VaultCabinet;
  folder: string;
  createdDocs: string[];
  existingDocs: string[];
}

const templateRegistry = new Map<string, VaultCabinetTemplate>();

export function registerVaultTemplate(template: VaultCabinetTemplate): void {
  const id = template.id.trim();
  if (!id) throw new Error("模板标识不能为空");
  templateRegistry.set(id, { ...template, id });
}

export function getVaultTemplate(id: string): VaultCabinetTemplate | undefined {
  return templateRegistry.get(id.trim());
}

export function listVaultTemplates(): VaultCabinetTemplate[] {
  return [...templateRegistry.values()];
}

const DEFAULT_TEMPLATES: readonly VaultCabinetTemplate[] = [
  {
    id: "headquarters",
    defaultCategory: "总指挥部档案",
    defaultSummary: () => "总指挥部组织记忆：目标、总体规划、重要决策、进展与交付记录",
    docs: [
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
  },
  {
    id: "jurisdiction",
    defaultCategory: "辖区档案",
    defaultSummary: (title) => `${title}组织记忆：工作计划、开发日志、待解决问题与技术经验`,
    docs: [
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
  },
];

for (const tpl of DEFAULT_TEMPLATES) {
  registerVaultTemplate(tpl);
}

/**
 * 幂等按模板初始化文件柜；已有文件柜直接复用，已有文档绝不覆盖。
 */
export function applyVaultTemplate(
  vault: VaultPort,
  input: ApplyVaultTemplateInput,
): ApplyVaultTemplateResult {
  const tpl = getVaultTemplate(input.templateId);
  if (!tpl) {
    throw new Error("请为文件柜选择有效的档案模板");
  }
  const folder = input.folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!folder) throw new Error("文件柜目录不能为空");
  const title = input.title.trim();
  if (!title) throw new Error("文件柜标题不能为空");

  const cabinetInput: VaultCabinetInput = {
    title,
    category: input.category ?? tpl.defaultCategory,
    ...(input.graphId ? { graphId: input.graphId } : {}),
    summary: input.summary ?? tpl.defaultSummary(title),
  };
  const mk = vault.mkdir(folder, cabinetInput);
  if (!mk.cabinet) throw new Error(`未能创建文件柜：${folder}`);

  const createdDocs: string[] = [];
  const existingDocs: string[] = [];
  if (input.seedDefaultDocs) {
    for (const doc of tpl.docs) {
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
