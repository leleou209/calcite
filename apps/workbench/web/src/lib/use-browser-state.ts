/**
 * React Hooks：订阅与更新全局网页收藏夹及最近访问历史。
 * 与纯函数模块 `browser-state-store.ts` 分离，确保纯逻辑可由 `node --test` 直接单测。
 */
import { useCallback, useEffect, useState } from "react";
import {
  BROWSER_BOOKMARKS_STORAGE_KEY,
  BROWSER_HISTORY_STORAGE_KEY,
  readBrowserBookmarks,
  readBrowserHistory,
  subscribeBrowserBookmarks,
  subscribeBrowserHistory,
  writeBrowserBookmarks,
  writeBrowserHistory,
  type BrowserBookmark,
  type BrowserHistoryEntry,
} from "./browser-state-store.ts";

export function useBrowserBookmarks(): [
  BrowserBookmark[],
  (updater: (prev: BrowserBookmark[]) => BrowserBookmark[]) => void,
] {
  const [items, setItems] = useState<BrowserBookmark[]>(() => readBrowserBookmarks());

  useEffect(() => {
    const sync = () => setItems(readBrowserBookmarks());
    const unsub = subscribeBrowserBookmarks(sync);
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === BROWSER_BOOKMARKS_STORAGE_KEY) sync();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("storage", onStorage);
    }
    return () => {
      unsub();
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", onStorage);
      }
    };
  }, []);

  const update = useCallback((updater: (prev: BrowserBookmark[]) => BrowserBookmark[]): void => {
    const next = writeBrowserBookmarks(updater(readBrowserBookmarks()));
    setItems(next);
  }, []);

  return [items, update];
}

export function useBrowserHistory(): [
  BrowserHistoryEntry[],
  (updater: (prev: BrowserHistoryEntry[]) => BrowserHistoryEntry[]) => void,
] {
  const [items, setItems] = useState<BrowserHistoryEntry[]>(() => readBrowserHistory());

  useEffect(() => {
    const sync = () => setItems(readBrowserHistory());
    const unsub = subscribeBrowserHistory(sync);
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === BROWSER_HISTORY_STORAGE_KEY) sync();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("storage", onStorage);
    }
    return () => {
      unsub();
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", onStorage);
      }
    };
  }, []);

  const update = useCallback((updater: (prev: BrowserHistoryEntry[]) => BrowserHistoryEntry[]): void => {
    const next = writeBrowserHistory(updater(readBrowserHistory()));
    setItems(next);
  }, []);

  return [items, update];
}
