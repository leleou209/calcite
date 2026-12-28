/**
 * 模型分类（前端入口）：直接复用 @calcite/contract 里的纯函数实现——daemon 与前端同一份算法，
 * 前端不再自己猜“哪个是老模型”。浏览器端不能经 `@calcite/contract` 根入口运行时导入（它会拉入 node:crypto），
 * 因此这里按相对路径直接引用零依赖的分类文件。
 */
export * from "../../../../../packages/contract/src/model-classification.ts";
