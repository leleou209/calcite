/**
 * 极简 Electron 环境声明（仅覆盖 `apps/desktop` 实际使用的白名单 API）。
 *
 * 目的：在未下载 100MB Electron 二进制 / 未安装 electron 依赖的 CI 或开发机上，
 * `pnpm typecheck` 与 `apps/desktop/scripts/build.mjs` 仍能零错误通过；
 * 运行时 `electron` 由宿主提供，esbuild 侧始终标记为 external。
 */
declare module "electron" {
  import type { Readable } from "node:stream";

  export interface Rectangle {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  export interface TitleBarOverlay {
    color?: string;
    symbolColor?: string;
    height?: number;
  }

  export interface WebPreferences {
    preload?: string;
    preloadURL?: string;
    contextIsolation?: boolean;
    nodeIntegration?: boolean;
    sandbox?: boolean;
    webSecurity?: boolean;
    webviewTag?: boolean;
  }

  export interface BrowserWindowConstructorOptions {
    width?: number;
    height?: number;
    minWidth?: number;
    minHeight?: number;
    x?: number;
    y?: number;
    show?: boolean;
    title?: string;
    icon?: NativeImage | string;
    backgroundColor?: string;
    titleBarStyle?: "default" | "hidden" | "hiddenInset";
    titleBarOverlay?: TitleBarOverlay | boolean;
    autoHideMenuBar?: boolean;
    webPreferences?: WebPreferences;
  }

  export interface NavigationHistory {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
  }

  export interface ContextMenuParams {
    x: number;
    y: number;
    isEditable: boolean;
    selectionText: string;
    editFlags: {
      canUndo: boolean;
      canRedo: boolean;
      canCut: boolean;
      canCopy: boolean;
      canPaste: boolean;
      canDelete: boolean;
      canSelectAll: boolean;
    };
  }

  export interface WebContents {
    readonly id?: number;
    reload(): void;
    openDevTools(): void;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" | "allow" }): void;
    on(
      event: "will-attach-webview",
      listener: (
        event: { preventDefault(): void },
        webPreferences: WebPreferences,
        params: Record<string, string>,
      ) => void,
    ): void;
    on(
      event: "context-menu",
      listener: (event: { preventDefault(): void }, params: ContextMenuParams) => void,
    ): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    once(event: string, listener: (...args: unknown[]) => void): void;
    removeListener(event: string, listener: (...args: unknown[]) => void): void;
    send(channel: string, ...args: unknown[]): void;
    isDestroyed(): boolean;
    getURL(): string;
    getTitle(): string;
    isLoading(): boolean;
    loadURL(url: string): Promise<void>;
    executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
    capturePage(): Promise<NativeImage>;
    readonly navigationHistory?: NavigationHistory;
    canGoBack?(): boolean;
    canGoForward?(): boolean;
    goBack?(): void;
    goForward?(): void;
  }

  export class BrowserWindow {
    static fromWebContents(webContents: unknown): BrowserWindow | null;
    constructor(options?: BrowserWindowConstructorOptions);
    readonly webContents: WebContents;
    loadURL(url: string): Promise<void>;
    loadFile(filePath: string): Promise<void>;
    show(): void;
    hide(): void;
    focus(): void;
    moveTop(): void;
    minimize(): void;
    close(): void;
    destroy(): void;
    isDestroyed(): boolean;
    isMinimized(): boolean;
    restore(): void;
    isMaximized(): boolean;
    maximize(): void;
    unmaximize(): void;
    isFullScreen(): boolean;
    setFullScreen(flag: boolean): void;
    setMenuBarVisibility(visible: boolean): void;
    getBounds(): Rectangle;
    setBounds(bounds: Partial<Rectangle>): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    once(event: string, listener: (...args: unknown[]) => void): this;
    removeAllListeners(event?: string): this;
  }

  export interface UtilityProcess {
    readonly pid?: number;
    readonly stdout?: Readable | null;
    readonly stderr?: Readable | null;
    kill(): boolean;
    postMessage(message: unknown): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    once(event: string, listener: (...args: unknown[]) => void): this;
  }

  export interface UtilityProcessOptions {
    env?: NodeJS.ProcessEnv;
    execArgv?: string[];
    serviceName?: string;
    allowLoadingUnsignedLibraries?: boolean;
  }

  export interface NativeImage {
    isEmpty(): boolean;
    resize(options: { width?: number; height?: number }): NativeImage;
    toPNG(): Buffer;
    getSize(): { width: number; height: number };
  }

  export interface MenuItemConstructorOptions {
    label?: string;
    type?: "normal" | "separator" | "checkbox";
    role?: string;
    enabled?: boolean;
    accelerator?: string;
    click?: (...args: unknown[]) => void;
    submenu?: MenuItemConstructorOptions[];
  }

  export class Menu {
    static buildFromTemplate(template: MenuItemConstructorOptions[]): Menu;
    static setApplicationMenu(menu: Menu | null): void;
    popup(options?: { window?: BrowserWindow; x?: number; y?: number }): void;
  }

  export class Tray {
    constructor(image: NativeImage);
    setToolTip(toolTip: string): void;
    setContextMenu(menu: Menu | null): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    destroy(): void;
  }

  export class Notification {
    constructor(options: { title: string; body: string });
    show(): void;
    static isSupported(): boolean;
  }

  export interface OpenDialogOptions {
    title?: string;
    defaultPath?: string;
    properties?: Array<"openFile" | "openDirectory" | "multiSelections" | "createDirectory">;
    filters?: Array<{ name: string; extensions: string[] }>;
  }

  export interface OpenDialogReturnValue {
    canceled: boolean;
    filePaths: string[];
  }

  export const app: {
    isPackaged: boolean;
    requestSingleInstanceLock(): boolean;
    quit(): void;
    exit(code?: number): void;
    whenReady(): Promise<void>;
    getPath(name: "home" | "userData" | "appData" | "temp" | "exe" | "resources"): string;
    setPath(name: string, path: string): void;
    setAppUserModelId(id: string): void;
    setName(name: string): void;
    setAsDefaultProtocolClient?(protocol: string, path?: string, args?: string[]): boolean;
    commandLine: {
      appendSwitch(switchName: string, value?: string): void;
    };
    on(event: string, listener: (...args: unknown[]) => void): void;
    once(event: string, listener: (...args: unknown[]) => void): void;
  };

  export const dialog: {
    showOpenDialog(window: BrowserWindow | null, options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
    showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
    showErrorBox(title: string, content: string): void;
  };

  export const ipcMain: {
    handle(channel: string, listener: (event: { sender: WebContents }, ...args: unknown[]) => unknown): void;
    removeHandler(channel: string): void;
  };

  export const ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    send(channel: string, ...args: unknown[]): void;
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
    removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  };

  export const webContents: {
    fromId(id: number): WebContents | undefined;
  };

  export const globalShortcut: {
    register(accelerator: string, callback: () => void): boolean;
    unregister(accelerator: string): void;
    unregisterAll(): void;
    isRegistered(accelerator: string): boolean;
  };

  export const session: {
    defaultSession: {
      webRequest: {
        onBeforeSendHeaders(
          filter: { urls: string[] },
          listener: (
            details: { requestHeaders: Record<string, string> },
            callback: (response: { requestHeaders?: Record<string, string> }) => void,
          ) => void,
        ): void;
      };
    };
    fromPartition(partition: string): {
      setProxy(config: Record<string, unknown>): Promise<void>;
      clearStorageData(): Promise<void>;
      clearCache(): Promise<void>;
    };
  };

  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: unknown): void;
  };

  export const webUtils: {
    getPathForFile(file: unknown): string;
  };

  export const shell: {
    openPath(path: string): Promise<string>;
    showItemInFolder(fullPath: string): void;
    openExternal(url: string): Promise<void>;
  };

  export const clipboard: {
    readText(): string;
    writeText(text: string): void;
    readImage(): NativeImage;
  };

  export const nativeImage: {
    createFromDataURL(dataURL: string): NativeImage;
    createFromPath(path: string): NativeImage;
    createEmpty(): NativeImage;
  };

  export const utilityProcess: {
    fork(modulePath: string, args?: string[], options?: UtilityProcessOptions): UtilityProcess;
  };
}

interface CalciteBrowserOpenRequestPayload {
  url?: string;
}

interface CalciteBrowserAgentActivityPayload {
  action: string;
  detail?: string;
  url?: string;
  busy: boolean;
}

interface CalciteDesktopEmergencyStopPayload {
  reason: string;
  at: number;
}

interface CalciteDesktopApi {
  readonly isDesktop: true;
  readonly platform: "win32" | "darwin" | "linux";
  getDaemonConnection(): Promise<{ baseUrl: string; token: string }>;
  pickDirectory(opts?: { title?: string; defaultPath?: string }): Promise<string | null>;
  pickFiles(opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string[]>;
  getPathForFile(file: File): string;
  revealInFolder(fullPath: string): Promise<boolean>;
  openPath(fullPath: string): Promise<boolean>;
  notify(opts: { title: string; body: string }): Promise<boolean>;
  readPrefs(): Promise<Record<string, unknown>>;
  writePref(key: string, value: unknown): Promise<boolean>;
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<boolean>;
  windowClose(): Promise<void>;
  windowIsMaximized(): Promise<boolean>;
  onWindowMaximizedChange(cb: (maximized: boolean) => void): () => void;
  registerBrowserWebContents(webContentsId: number): Promise<boolean>;
  unregisterBrowserWebContents(webContentsId?: number): Promise<boolean>;
  desktopEmergencyStop(reason?: string): Promise<boolean>;
  onBrowserOpenRequest(cb: (payload: CalciteBrowserOpenRequestPayload) => void): () => void;
  onBrowserAgentActivity(cb: (payload: CalciteBrowserAgentActivityPayload) => void): () => void;
  onDesktopEmergencyStop(cb: (payload: CalciteDesktopEmergencyStopPayload) => void): () => void;
  consumePendingDeepLink?(): Promise<{ kind: "graph" | "run" | "mission"; id: string; branchId?: string } | null>;
  onDeepLink?(cb: (payload: { kind: "graph" | "run" | "mission"; id: string; branchId?: string }) => void): () => void;
}

interface Window {
  calciteDesktop?: CalciteDesktopApi;
}
