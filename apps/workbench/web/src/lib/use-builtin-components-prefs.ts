/**
 * React Hook：实时订阅与更新内置组件管理偏好。
 * 与纯函数模块 `builtin-components-prefs.ts` 分离，确保纯逻辑模块保持零第三方依赖并可由 Node 原生单测直接导入。
 */
import { useCallback, useEffect, useState } from "react";
import {
  BUILTIN_COMPONENTS_STORAGE_KEY,
  patchBuiltinComponentsPrefs,
  readBuiltinComponentsPrefs,
  subscribeBuiltinComponentsPrefs,
  type BuiltinComponentsPrefsSnapshot,
} from "./builtin-components-prefs.ts";

export function useBuiltinComponentsPrefs(): [
  BuiltinComponentsPrefsSnapshot,
  (updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot) => void,
] {
  const [prefs, setPrefs] = useState<BuiltinComponentsPrefsSnapshot>(() => readBuiltinComponentsPrefs());

  useEffect(() => {
    const sync = () => setPrefs(readBuiltinComponentsPrefs());
    const unsub = subscribeBuiltinComponentsPrefs(sync);
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === BUILTIN_COMPONENTS_STORAGE_KEY) sync();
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

  const update = useCallback(
    (updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot): void => {
      setPrefs(patchBuiltinComponentsPrefs(updater));
    },
    [],
  );

  return [prefs, update];
}
