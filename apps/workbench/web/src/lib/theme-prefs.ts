/**
 * 全站色彩主题、画布背格与软特效偏好管理（向下兼容门面）。
 *
 * 实际实现已解构至 `lib/appearance/`（schema / presets / resolver / apply-tokens / backdrop-svg / store）。
 * 本文件保留完整旧导出签名，确保现有组件与单元测试零破坏。
 */
export * from "./appearance/index.ts";
