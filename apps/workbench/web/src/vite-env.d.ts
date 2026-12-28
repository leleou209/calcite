declare module "*.png" {
  const src: string;
  export default src;
}
declare module "*.svg" {
  const src: string;
  export default src;
}
declare module "*.webp" {
  const src: string;
  export default src;
}
declare module "*.md?raw" {
  const src: string;
  export default src;
}
declare module "*?worker" {
  class ViteWorker extends Worker {
    constructor();
  }
  export default ViteWorker;
}
