/**
 * Pure TypeScript helpers & security constants for Sandboxed Live HTML5 Preview.
 * Zero React/DOM dependencies so Node native `node:test` can import directly.
 */

export const HTML_LIVE_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock";
export const HTML_LIVE_ALLOW = "fullscreen; autoplay; gamepad; clipboard-write";

export interface HtmlPreviewRuntimeError {
  message: string;
  source?: string;
  line?: number;
  col?: number;
}

/** Detects whether an HTML document contains scripts, canvas, handlers, or local subresources. */
export function detectInteractiveHtml(html: string): boolean {
  if (!html) return false;
  return (
    /<script\b/i.test(html) ||
    /<canvas\b/i.test(html) ||
    /<link\b[^>]*\brel\s*=\s*["']?stylesheet\b/i.test(html) ||
    /\son[a-z]{2,20}\s*=/i.test(html) ||
    /\b(?:src|href)\s*=\s*["'](?:\.?\/|[^"'#:]+?\.(?:css|js|mjs|png|jpe?g|webp|gif|svg|mp3|wav|ogg|wasm|json))/i.test(html)
  );
}
