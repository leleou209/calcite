/**
 * Architecture Gates [AG-11], [AG-12], and [AG-03] (Hardened Global AST Edition).
 *
 * - [AG-11]: Single source of truth for workbench tab-page registry:
 *   12 canonical kinds, no standalone `"collab-table"` or `"knowledge"` kind,
 *   and `WorkbenchEmptyView` + `WorkbenchTabBar` consume `tab-page-registry`.
 * - [AG-12]: Zero route blacklist gating `<BottomConsole` / `<BottomDockHost`
 *   in `App.tsx` (never `!isComponentsRoute`).
 * - [AG-03]: Zero native browser dialog calls (`window.confirm/alert/prompt`,
 *   `globalThis.confirm/alert/prompt`, `self.confirm/alert/prompt`, OR unshadowed
 *   bare `confirm()`/`alert()`/`prompt()`) across ALL of `apps/workbench/web/src/`
 *   verified via TypeScript AST (`ts.createSourceFile`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import {
  WORKBENCH_TAB_PAGE_SPECS,
  getAddMenuTabSpecs,
  getEmptyQuickCardSpecs,
} from "../../shell/tab-page-registry.ts";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "../support/read-sources.ts";

const FORBIDDEN_DIALOG_NAMES = new Set(["confirm", "alert", "prompt"]);
const GLOBAL_RECEIVERS = new Set(["window", "globalThis", "self"]);

function readSrc(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function bindingDeclaresName(nameNode: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(nameNode)) return nameNode.text === target;
  for (const el of nameNode.elements) {
    if (ts.isBindingElement(el) && bindingDeclaresName(el.name, target)) return true;
  }
  return false;
}

function statementDeclaresName(stmt: ts.Statement, target: string): boolean {
  if (ts.isVariableStatement(stmt)) {
    return stmt.declarationList.declarations.some((d) => bindingDeclaresName(d.name, target));
  }
  if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
    return stmt.name?.text === target;
  }
  if (ts.isImportDeclaration(stmt) && stmt.importClause) {
    if (stmt.importClause.name?.text === target) return true;
    const bindings = stmt.importClause.namedBindings;
    if (bindings) {
      if (ts.isNamespaceImport(bindings)) return bindings.name.text === target;
      return bindings.elements.some((el) => el.name.text === target);
    }
  }
  return false;
}

/** Check whether a bare identifier call is shadowed by a lexical local declaration in an enclosing scope. */
function isLocallyShadowed(node: ts.Node, target: string): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) {
      if (cur.statements.some((stmt) => statementDeclaresName(stmt, target))) return true;
    } else if (ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      if (cur.statements.some((stmt) => statementDeclaresName(stmt, target))) return true;
    } else if (ts.isFunctionLike(cur)) {
      if ("name" in cur && cur.name && ts.isIdentifier(cur.name) && cur.name.text === target) return true;
      if (cur.parameters.some((p) => bindingDeclaresName(p.name, target))) return true;
    } else if (ts.isCatchClause(cur) && cur.variableDeclaration) {
      if (bindingDeclaresName(cur.variableDeclaration.name, target)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function findNativeDialogCallsInAst(filePath: string, source: string): string[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isPropertyAccessExpression(expr) && FORBIDDEN_DIALOG_NAMES.has(expr.name.text)) {
        if (ts.isIdentifier(expr.expression) && GLOBAL_RECEIVERS.has(expr.expression.text)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${filePath}:${pos.line + 1}: ${expr.getText(sf)}()`);
        }
      } else if (ts.isIdentifier(expr) && FORBIDDEN_DIALOG_NAMES.has(expr.text)) {
        if (!isLocallyShadowed(node, expr.text)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${filePath}:${pos.line + 1}: bare ${expr.text}()`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

test("[AG-11] WorkbenchTabPageRegistry defines exactly 12 canonical kinds without standalone collab-table/knowledge", () => {
  const kinds = WORKBENCH_TAB_PAGE_SPECS.map((s) => s.kind);
  assert.equal(kinds.length, 12, `Expected 12 canonical tab kinds, got ${kinds.length}: ${kinds.join(", ")}`);
  assert.equal(new Set(kinds).size, 12, "Tab kinds must be unique");

  const expected = [
    "canvas",
    "versions",
    "factory",
    "missions",
    "data-knowledge",
    "triggers",
    "editor",
    "browser",
    "terminal",
    "app-specialists",
    "desktop",
    "settings",
  ];
  assert.deepEqual([...kinds].sort(), [...expected].sort());
  assert.ok(!(kinds as string[]).includes("collab-table"), "collab-table must NOT be a standalone tab kind");
  assert.ok(!(kinds as string[]).includes("knowledge"), "knowledge must NOT be a standalone tab kind");

  for (const spec of WORKBENCH_TAB_PAGE_SPECS) {
    assert.ok(spec.meta.labelKey, `${spec.kind} missing meta.labelKey`);
    assert.ok(spec.meta.labels.zh && spec.meta.labels.en, `${spec.kind} missing bilingual labels`);
    assert.ok(spec.instanceMode, `${spec.kind} missing instanceMode`);
    assert.ok(spec.scope, `${spec.kind} missing scope`);
    assert.ok(spec.layout.viewportMode && spec.layout.chrome, `${spec.kind} missing layout contract`);
    assert.ok(spec.lifecycle.keepAlive && spec.lifecycle.onWorkspaceSwitch, `${spec.kind} missing lifecycle contract`);
  }

  const addKinds = getAddMenuTabSpecs().map((s) => s.kind);
  const emptyKinds = getEmptyQuickCardSpecs().map((s) => s.kind);
  assert.deepEqual(emptyKinds, addKinds, "WorkbenchEmptyView and tab-add menu must stay in sync");
  assert.ok(emptyKinds.includes("missions"), "empty view must include missions");
  assert.ok(emptyKinds.includes("triggers"), "empty view must include triggers");
  assert.ok(emptyKinds.includes("data-knowledge"), "empty view must include data-knowledge");
  assert.ok(emptyKinds.includes("desktop"), "empty view must include desktop");

  const tabBarSrc = readSrc("components/WorkbenchTabBar.tsx");
  const emptySrc = readSrc("components/WorkbenchEmptyView.tsx");
  assert.match(tabBarSrc, /shell\/tab-page-registry\.ts/);
  assert.match(tabBarSrc, /getAddMenuTabSpecs/);
  assert.doesNotMatch(tabBarSrc, /zcode-hover-tip/);
  assert.match(emptySrc, /shell\/tab-page-registry\.ts/);
  assert.match(emptySrc, /getEmptyQuickCardSpecs/);
});

test("[AG-12] GlobalBottomDock is never gated behind !isComponentsRoute or route blacklists in App.tsx", () => {
  const appSrc = readSrc("App.tsx");
  const bottomMountMatch = appSrc.match(/\{[^}]*<BottomConsole\b/);
  assert.ok(bottomMountMatch, "App.tsx must mount <BottomConsole>");
  assert.doesNotMatch(
    bottomMountMatch[0],
    /isComponentsRoute/,
    "BottomConsole must NOT be hidden or unmounted by !isComponentsRoute",
  );
  assert.doesNotMatch(
    bottomMountMatch[0],
    /isFactoryRoute|isCanvasRoute|isEmptyTabsRoute/,
    "BottomConsole must NOT be gated by route blacklists",
  );

  const shellSrc = readSrc("components/Shell.tsx");
  assert.doesNotMatch(shellSrc, /<style\b/);
});

test("[AG-03] AST scan: zero native confirm/alert/prompt calls across ALL apps/workbench/web/src/", () => {
  // Self-verify AST scanner catches all forbidden forms and ignores comments/strings/shadowed locals
  const syntheticBad = `
    // window.confirm("comment ignored")
    const msg = "alert('string ignored')";
    const obj = { confirm: () => true };
    obj.confirm();
    function safe() { const confirm = () => true; return confirm(); }
    function bad() {
      window.confirm("a");
      globalThis.alert("b");
      prompt("c");
    }
  `;
  const syntheticHits = findNativeDialogCallsInAst("synthetic.ts", syntheticBad);
  assert.equal(syntheticHits.length, 3, `AST scanner must catch 3 native dialog calls, got: ${syntheticHits.join("; ")}`);

  const files = listWorkbenchFiles("", [".ts", ".tsx"]);
  assert.ok(files.length >= 400, `Expected full web/src AST scan (>=400 files), got ${files.length}`);

  const violations: string[] = [];
  for (const rel of files) {
    violations.push(...findNativeDialogCallsInAst(rel, readSrc(rel)));
  }

  assert.equal(
    violations.length,
    0,
    `[AG-03] Forbidden native browser dialog call(s) found:\n${violations.map((v) => `  - ${v}`).join("\n")}\nFix: use useConfirmDialog() / ConfirmDialog from components/ConfirmAction.tsx.`,
  );
});
