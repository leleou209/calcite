/**
 * Ensures `@excalidraw/excalidraw` loads its bundled `.woff2` fonts from same-origin
 * `/excalidraw-assets/` instead of falling back to `https://esm.sh/...` (which fails
 * offline and triggers CSP `font-src 'self' data:` violations).
 *
 * Import this module BEFORE `@excalidraw/excalidraw` in any chunk that mounts Excalidraw.
 */
const globalWindow = globalThis as unknown as { EXCALIDRAW_ASSET_PATH?: string | string[] };

if (typeof window !== "undefined" && !globalWindow.EXCALIDRAW_ASSET_PATH) {
  globalWindow.EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";
}
