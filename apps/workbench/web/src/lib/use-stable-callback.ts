import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * 返回恒定引用的回调，调用时始终执行最近一次渲染传入的 `fn`（无旧闭包）。
 * 用于把 App 里的内联箭头传给 `memo` 子树（如 FlowCanvas）而不破坏其浅比较。
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A): R => ref.current(...args), []);
}
