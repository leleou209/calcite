import { InteractionStore } from "./interaction-store.ts";
import { LayoutStore } from "./layout-store.ts";
import { ServerTruthStore } from "./server-truth.ts";

export { ServerTruthStore } from "./server-truth.ts";
export { LayoutStore } from "./layout-store.ts";
export { InteractionStore } from "./interaction-store.ts";

export const serverTruth = new ServerTruthStore();
export const layoutStore = new LayoutStore({ debounceMs: 500 });
export const interaction = new InteractionStore();
