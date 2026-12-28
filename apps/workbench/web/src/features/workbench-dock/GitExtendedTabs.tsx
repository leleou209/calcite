/**
 * Wave F1 · Git 扩展子页（本地分支切换/新建、提交历史、Stash 贮藏管理；零远程 push）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { dispatchAssistantPrompt } from "../editor-kernels/editor-ai-events.ts";
import { editorBufferStore } from "./editor-buffer-store.ts";

export type GitPanelTab = "changes" | "branches" | "log" | "stash";

export interface GitExtendedPanelsProps {
  tab: Exclude<GitPanelTab, "changes">;
  client: WorkspaceIdeClient;
  busy: boolean;
  L: (zh: string, en: string) => string;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onMutated: () => Promise<void>;
}

export function GitExtendedPanels({ tab, client, busy, L, onNotify, onMutated }: GitExtendedPanelsProps) {
  const [branches, setBranches] = useState<Array<{ name: string; current: boolean; lastCommit: string; subject: string }>>([]);
  const [commits, setCommits] = useState<Array<{ hash: string; shortHash: string; author: string; date: string; subject: string }>>([]);
  const [stashes, setStashes] = useState<Array<{ ref: string; date: string; message: string }>>([]);
  const [newBranch, setNewBranch] = useState("");
  const [stashNote, setStashNote] = useState("");
  const [loading, setLoading] = useState(true);
  const [localBusy, setLocalBusy] = useState(false);
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      if (tab === "branches") {
        const res = await client.gitBranches();
        if (seq === loadSeqRef.current) setBranches(res.branches ?? []);
      } else if (tab === "log") {
        const res = await client.gitLog(25);
        if (seq === loadSeqRef.current) setCommits(res.commits ?? []);
      } else if (tab === "stash") {
        const res = await client.gitStashList();
        if (seq === loadSeqRef.current) setStashes(res.entries ?? []);
      }
    } catch (err) {
      if (seq === loadSeqRef.current) onNotify?.(err instanceof Error ? err.message : String(err), "warn");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [client, onNotify, tab]);

  useEffect(() => {
    void load();
  }, [load]);

  const runOp = async (fn: () => Promise<void>, okMsg: string, notifyFiles = false) => {
    setLocalBusy(true);
    try {
      await fn();
      if (notifyFiles) editorBufferStore.notifyFilesChanged();
      onNotify?.(okMsg, "success");
      await load();
      await onMutated();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLocalBusy(false);
    }
  };

  if (tab === "branches") {
    return (
      <div className="ide-sidebar-scroll" data-testid="ide-git-branches-panel" style={{ padding: 10, display: "grid", gap: 8 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            type="text"
            className="ide-input mono"
            data-testid="ide-git-new-branch-input"
            value={newBranch}
            onChange={(e) => setNewBranch(e.target.value)}
            placeholder={L("新分支名，如 feat/outline", "New branch name…")}
            style={{ flex: 1, fontSize: 11.5 }}
          />
          <button
            type="button"
            className="ide-btn-chip solid"
            data-testid="ide-git-create-branch-btn"
            disabled={busy || localBusy || !newBranch.trim()}
            onClick={() => {
              const name = newBranch.trim();
              void runOp(async () => {
                await client.gitCheckout({ branch: name, create: true });
                setNewBranch("");
              }, L(`已新建并切到分支 ${name}`, `Created & switched to ${name}`), true);
            }}
          >
            <UiIcon name="plus" size={11} />
            <span>{L("新建切换", "Create")}</span>
          </button>
        </div>

        {loading && branches.length === 0 ? (
          <div className="ide-sidebar-meta" data-testid="ide-git-branches-loading">{L("正在读取分支列表…", "Loading branches…")}</div>
        ) : (
        <div style={{ display: "grid", gap: 4 }}>
          {branches.map((b) => (
            <div key={b.name} className="ide-git-file-row" data-testid={`ide-git-branch-item-${b.name}`}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                  <UiIcon name="git-branch" size={11} />
                  <strong className="mono">{b.name}</strong>
                  {b.current && <span className="ide-count-pill">{L("当前", "HEAD")}</span>}
                  <span className="mono subtle" style={{ fontSize: 10 }}>{b.lastCommit}</span>
                </div>
                {b.subject && <div className="ide-problem-msg" style={{ fontSize: 10.5, color: "var(--muted)" }}>{b.subject}</div>}
              </div>
              {!b.current && (
                <button
                  type="button"
                  className="ide-btn-chip"
                  disabled={busy || localBusy}
                  onClick={() =>
                    void runOp(
                      async () => { await client.gitCheckout({ branch: b.name }); },
                      L(`已切换至分支 ${b.name}`, `Switched to ${b.name}`),
                      true,
                    )
                  }
                >
                  <span>{L("切换", "Checkout")}</span>
                </button>
              )}
            </div>
          ))}
        </div>
        )}
      </div>
    );
  }

  if (tab === "log") {
    return (
      <div className="ide-sidebar-scroll" data-testid="ide-git-log-panel" style={{ padding: 10, display: "grid", gap: 6 }}>
        {loading && commits.length === 0 ? (
          <div className="ide-sidebar-meta" data-testid="ide-git-log-loading">{L("正在读取提交历史…", "Loading commit history…")}</div>
        ) : commits.length === 0 ? (
          <div className="ide-sidebar-meta">{L("暂无本地提交历史", "No local commits yet")}</div>
        ) : (
          commits.map((c) => (
            <div key={c.hash} className="ide-git-file-row" data-testid="ide-git-log-item" style={{ alignItems: "flex-start" }}>
              <div style={{ minWidth: 0, flex: 1, display: "grid", gap: 2 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span className="ide-count-pill mono">{c.shortHash}</span>
                  <span style={{ fontSize: 11.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.subject}</span>
                </div>
                <span style={{ fontSize: 10, color: "var(--muted)" }}>{c.author} · {c.date}</span>
              </div>
              <button
                type="button"
                className="ide-icon-btn"
                title={L("让 AI 分析这次提交", "Ask AI to explain this commit")}
                onClick={() =>
                  dispatchAssistantPrompt(
                    L(`请分析本地 Git 提交 ${c.shortHash}（${c.subject}）的改动影响与潜在风险。`, `Please inspect local commit ${c.shortHash} ("${c.subject}") and summarize its impact.`),
                  )
                }
              >
                <UiIcon name="sparkles" size={11} />
              </button>
            </div>
          ))
        )}
      </div>
    );
  }

  return (
    <div className="ide-sidebar-scroll" data-testid="ide-git-stash-panel" style={{ padding: 10, display: "grid", gap: 8 }}>
      <div style={{ display: "flex", gap: 6 }}>
        <input
          type="text"
          className="ide-input"
          data-testid="ide-git-stash-input"
          value={stashNote}
          onChange={(e) => setStashNote(e.target.value)}
          placeholder={L("贮藏备注（可选）", "Stash note (optional)…")}
          style={{ flex: 1, fontSize: 11.5 }}
        />
        <button
          type="button"
          className="ide-btn-chip solid"
          data-testid="ide-git-stash-push-btn"
          disabled={busy || localBusy}
          onClick={() => {
            const msg = stashNote.trim();
            void runOp(async () => {
              await client.gitStashOp({ action: "push", ...(msg ? { message: msg } : {}) });
              setStashNote("");
            }, L("已将当前工作区改动贮藏到 Stash", "Stashed workspace changes"), true);
          }}
        >
          <UiIcon name="archive" size={11} />
          <span>{L("贮藏", "Stash")}</span>
        </button>
      </div>

      {loading && stashes.length === 0 ? (
        <div className="ide-sidebar-meta" data-testid="ide-git-stash-loading">{L("正在读取贮藏列表…", "Loading stash entries…")}</div>
      ) : stashes.length === 0 ? (
        <div className="ide-sidebar-meta">{L("当前没有贮藏条目", "No stash entries")}</div>
      ) : (
        <div style={{ display: "grid", gap: 4 }}>
          {stashes.map((s) => (
            <div key={s.ref} className="ide-git-file-row" data-testid="ide-git-stash-item">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
                  <span className="ide-count-pill mono">{s.ref}</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.message}</span>
                </div>
                <span style={{ fontSize: 10, color: "var(--muted)" }}>{s.date}</span>
              </div>
              <div className="ide-git-row-actions">
                <button
                  type="button"
                  className="ide-btn-chip"
                  disabled={busy || localBusy}
                  onClick={() => void runOp(async () => { await client.gitStashOp({ action: "pop", ref: s.ref }); }, L(`已弹出 ${s.ref}`, `Popped ${s.ref}`), true)}
                >
                  <span>Pop</span>
                </button>
                <button
                  type="button"
                  className="ide-icon-btn danger"
                  title={L("丢弃此贮藏", "Drop stash")}
                  disabled={busy || localBusy}
                  onClick={() => void runOp(async () => { await client.gitStashOp({ action: "drop", ref: s.ref }); }, L(`已丢弃 ${s.ref}`, `Dropped ${s.ref}`))}
                >
                  <UiIcon name="trash" size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
