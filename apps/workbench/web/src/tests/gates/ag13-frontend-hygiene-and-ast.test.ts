// Architecture Gate [AG-13] — Frontend Hygiene & TypeScript AST Guards.
//
// - [AG-13a] P0-1 Anti-Regression AST Gate: EVERY `.tsx`/`.ts` function calling `useConfirmDialog()`
//   must mount `<var>.dialog` in JSX directly, pass it to an immediate child overlay component that
//   renders `.dialog` in JSX, or (for custom `use*` hooks) return it to consumer component(s) that
//   mount `.dialog` in JSX.
// - [AG-13b] Zero `as any` / `<any>` type assertions across ALL `web/src/**/*.{ts,tsx}` (excl. tests).
// - [AG-13c] Global Empty-Catch Ratchet across ALL `web/src/**/*.{ts,tsx}` (excl. tests), locked at
//   `<= currentCount` globally and per-file so zero new silent `catch {}` blocks can be added.
// - [AG-13d] Global 800-Line File Ratchet across ALL `web/src/**/*.{ts,tsx}` (excl. tests), locking
//   ONLY the 7 existing legacy files at their current ceilings.
// - [AG-13e] CSS Custom Property Integrity Check verifying core `--surface-*`, `--text-*`,
//   `--border*`, `--node-*`, `--fx-*` tokens and all fallback-free `var(--...)` references in
//   `styles/02b-motion-and-micro-ui.css` are defined in `styles/`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import {
  WORKBENCH_SRC_DIR,
  listWorkbenchFiles,
  readWorkbenchStylesBundle,
} from "../support/read-sources.ts";

function parseSource(rel: string, code?: string): ts.SourceFile {
  const text = code ?? readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
  return ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function getEnclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

function getFunctionName(fn: ts.FunctionLikeDeclaration): string {
  if ("name" in fn && fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) return fn.parent.name.text;
  return "<anonymous>";
}

function resolveImportToRel(fromRel: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const baseDir = path.posix.dirname(fromRel);
  const candidate = path.posix.normalize(path.posix.join(baseDir, specifier));
  const tries = [
    candidate,
    `${candidate}.tsx`,
    `${candidate}.ts`,
    path.posix.join(candidate, "index.tsx"),
    path.posix.join(candidate, "index.ts"),
  ];
  for (const t of tries) {
    if (existsSync(path.join(WORKBENCH_SRC_DIR, t))) return t;
  }
  return null;
}

function followBarrelExport(barrelRel: string, exportedName: string): string {
  if (barrelRel.endsWith(".tsx")) return barrelRel;
  const abs = path.join(WORKBENCH_SRC_DIR, barrelRel);
  if (!existsSync(abs)) return barrelRel;
  const sf = parseSource(barrelRel);
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const targetRel = resolveImportToRel(barrelRel, stmt.moduleSpecifier.text);
    if (!targetRel) continue;
    if (!stmt.exportClause) {
      // export * from "./..."
      if (targetRel.endsWith(".tsx")) return targetRel;
    } else if (ts.isNamedExports(stmt.exportClause)) {
      if (stmt.exportClause.elements.some((el) => el.name.text === exportedName)) {
        return targetRel;
      }
    }
  }
  return barrelRel;
}

function collectImports(sf: ts.SourceFile, fromRel: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const resolved = resolveImportToRel(fromRel, stmt.moduleSpecifier.text);
    if (!resolved || !stmt.importClause) continue;
    if (stmt.importClause.name) map.set(stmt.importClause.name.text, resolved);
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const origName = el.propertyName?.text ?? el.name.text;
        map.set(el.name.text, followBarrelExport(resolved, origName));
      }
    }
  }
  return map;
}

/** Check if an AST subtree renders `<anything>.dialog` as a JSX child expression `{...}` (ignoring JSX attribute expressions). */
function rendersDialogInJsx(root: ts.Node, specificVarName?: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) {
      const scanExpr = (expr: ts.Node): void => {
        if (found) return;
        if (ts.isPropertyAccessExpression(expr) && expr.name.text === "dialog") {
          if (!specificVarName) {
            found = true;
            return;
          }
          const targetText = expr.expression.getText();
          if (targetText === specificVarName || targetText.endsWith(`.${specificVarName}`)) {
            found = true;
            return;
          }
        }
        ts.forEachChild(expr, scanExpr);
      };
      scanExpr(node.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/** Check if a function bundles `varName` into a local object (e.g. `const ctx = { ..., confirmDialog }`) or passes it directly to a JSX child component. */
function findChildComponentsReceivingVar(
  fn: ts.FunctionLikeDeclaration,
  varName: string,
  imports: Map<string, string>,
): string[] {
  const carrierVars = new Set<string>([varName]);
  const collectCarriers = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      let referencesCarrier = false;
      const checkRef = (child: ts.Node): void => {
        if (referencesCarrier) return;
        if (ts.isIdentifier(child) && carrierVars.has(child.text)) {
          referencesCarrier = true;
        } else if (ts.isShorthandPropertyAssignment(child) && carrierVars.has(child.name.text)) {
          referencesCarrier = true;
        } else {
          ts.forEachChild(child, checkRef);
        }
      };
      checkRef(node.initializer);
      if (referencesCarrier) carrierVars.add(node.name.text);
    }
    ts.forEachChild(node, collectCarriers);
  };
  collectCarriers(fn);

  const childModules: string[] = [];
  const visitJsx = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = ts.isIdentifier(node.tagName) ? node.tagName.text : null;
      if (tagName && imports.has(tagName)) {
        let passesCarrier = false;
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            const checkExpr = (expr: ts.Node): void => {
              if (ts.isIdentifier(expr) && carrierVars.has(expr.text)) passesCarrier = true;
              else ts.forEachChild(expr, checkExpr);
            };
            checkExpr(attr.initializer.expression);
          } else if (ts.isJsxSpreadAttribute(attr)) {
            const checkExpr = (expr: ts.Node): void => {
              if (ts.isIdentifier(expr) && carrierVars.has(expr.text)) passesCarrier = true;
              else ts.forEachChild(expr, checkExpr);
            };
            checkExpr(attr.expression);
          }
        }
        if (passesCarrier) {
          childModules.push(imports.get(tagName)!);
        }
      }
    }
    ts.forEachChild(node, visitJsx);
  };
  visitJsx(fn);
  return childModules;
}

function functionReturnsVarInObject(fn: ts.FunctionLikeDeclaration, varName: string): boolean {
  let returned = false;
  const visit = (node: ts.Node): void => {
    if (returned) return;
    if (ts.isReturnStatement(node) && node.expression) {
      const check = (expr: ts.Node): void => {
        if (returned) return;
        if (ts.isShorthandPropertyAssignment(expr) && expr.name.text === varName) returned = true;
        else if (ts.isPropertyAssignment(expr) && ts.isIdentifier(expr.initializer) && expr.initializer.text === varName) returned = true;
        else if (ts.isIdentifier(expr) && expr.text === varName) returned = true;
        else ts.forEachChild(expr, check);
      };
      check(node.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return returned;
}

function checkConfirmDialogMountInFile(
  rel: string,
  sf: ts.SourceFile,
  allParsedTsx: Map<string, ts.SourceFile>,
  allImportsByFile: Map<string, Map<string, string>>,
): string[] {
  const failures: string[] = [];
  const imports = allImportsByFile.get(rel) ?? collectImports(sf, rel);

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "useConfirmDialog"
    ) {
      const fn = getEnclosingFunction(node);
      const fnName = fn ? getFunctionName(fn) : "<top-level>";
      const varName =
        ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
          ? node.parent.name.text
          : null;

      if (!fn || !varName) {
        failures.push(`${rel}: useConfirmDialog() result in ${fnName} is not bound to an identifier variable`);
        return;
      }

      // 1) Direct JSX mount `{confirmDialog.dialog}` inside this function
      if (rendersDialogInJsx(fn, varName)) return;

      // 2) Passed to an immediate child overlay component that renders `.dialog` in JSX
      const childMods = findChildComponentsReceivingVar(fn, varName, imports);
      for (const childRel of childMods) {
        const childSf = allParsedTsx.get(childRel) ?? (existsSync(path.join(WORKBENCH_SRC_DIR, childRel)) ? parseSource(childRel) : null);
        if (childSf && rendersDialogInJsx(childSf)) return;
      }

      // 3) Custom hook (`use*`) returning `confirmDialog`: verify ALL consumer TSX components mount `.dialog`
      if (fnName.startsWith("use") && functionReturnsVarInObject(fn, varName)) {
        let consumerCount = 0;
        const missingConsumers: string[] = [];
        for (const [consumerRel, consumerSf] of allParsedTsx.entries()) {
          if (consumerRel === rel) continue;
          const consumerImports = allImportsByFile.get(consumerRel) ?? collectImports(consumerSf, consumerRel);
          const callsHook = (n: ts.Node): void => {
            if (
              ts.isCallExpression(n) &&
              ts.isIdentifier(n.expression) &&
              n.expression.text === fnName
            ) {
              consumerCount += 1;
              const consumerFn = getEnclosingFunction(n);
              const consumerFnName = consumerFn ? getFunctionName(consumerFn) : "<top-level>";
              const hookResultVar =
                ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)
                  ? n.parent.name.text
                  : null;
              let thisConsumerMounts = Boolean(consumerFn && rendersDialogInJsx(consumerFn));
              if (!thisConsumerMounts && consumerFn && hookResultVar) {
                const consumerChildren = findChildComponentsReceivingVar(consumerFn, hookResultVar, consumerImports);
                for (const childRel of consumerChildren) {
                  const childSf = allParsedTsx.get(childRel);
                  if (childSf && rendersDialogInJsx(childSf)) {
                    thisConsumerMounts = true;
                    break;
                  }
                }
              }
              if (!thisConsumerMounts) {
                missingConsumers.push(`${consumerRel} (${consumerFnName})`);
              }
            }
            ts.forEachChild(n, callsHook);
          };
          callsHook(consumerSf);
        }
        if (consumerCount === 0) {
          failures.push(`${rel} (${fnName}): custom hook calls useConfirmDialog() but no consumer component mounts .dialog in JSX`);
        } else if (missingConsumers.length > 0) {
          failures.push(
            `${rel} (${fnName}): custom hook consumer(s) do not mount .dialog in JSX: ${missingConsumers.join(", ")}`,
          );
        }
        return;
      }

      failures.push(`${rel} (${fnName}): calls useConfirmDialog() as "${varName}" but never renders {${varName}.dialog} (directly or via child overlay)`);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return failures;
}

/** [AG-13c] Locked empty catch {} baseline — ZERO EXEMPTIONS ACHIEVED across ALL frontend source files. */
const AG13_EMPTY_CATCH_MAX_TOTAL = 0;
const AG13_EMPTY_CATCH_BASELINE: Readonly<Record<string, number>> = {};

/** [AG-13d] Locked legacy 800-line allowlist (exact 7 files; zero new files >800 lines allowed). */
const AG13_800_LINE_LIMIT = 800;
const AG13_LEGACY_OVER_800_ALLOWLIST: Readonly<Record<string, number>> = {
  "lib/prefab-factory-logic.ts": 3055,
  "types.ts": 1740,
  "lib/wiring-ui.ts": 980,
  "components/wave3-ui-logic.ts": 972,
  "components/BottomConsole.tsx": 858,
  "lib/error-diagnostics-ui.ts": 858,
  "lib/i18n.ts": 835,
};

test("[AG-13a] P0-1 Anti-Regression AST Gate: every useConfirmDialog() caller mounts .dialog in JSX", () => {
  // Self-verify detector catches an unmounted useConfirmDialog() regression
  const syntheticUnmounted = parseSource(
    "synthetic/BadDialog.tsx",
    `export function BadDialog() { const confirmDialog = useConfirmDialog(); return <button onClick={() => confirmDialog.ask({ title: "x", message: "y", onConfirm: () => {} })}>Del</button>; }`,
  );
  const syntheticFailures = checkConfirmDialogMountInFile(
    "synthetic/BadDialog.tsx",
    syntheticUnmounted,
    new Map(),
    new Map(),
  );
  assert.equal(syntheticFailures.length, 1, "AST gate must flag unmounted useConfirmDialog() in synthetic regression");

  // Self-verify attribute-only `{confirmDialog.dialog}` (JsxAttribute) is NOT treated as a JSX mount
  const syntheticAttrOnly = parseSource(
    "synthetic/AttrOnlyDialog.tsx",
    `export function AttrOnlyDialog() { const confirmDialog = useConfirmDialog(); return <div data-x={confirmDialog.dialog} />; }`,
  );
  const attrOnlyFailures = checkConfirmDialogMountInFile(
    "synthetic/AttrOnlyDialog.tsx",
    syntheticAttrOnly,
    new Map(),
    new Map(),
  );
  assert.equal(attrOnlyFailures.length, 1, "AST gate must ignore JsxExpression inside JsxAttribute");

  // Self-verify ALL consumers of a custom `use*` confirm hook must mount `.dialog`
  const syntheticHook = parseSource(
    "synthetic/useSharedConfirm.ts",
    `export function useSharedConfirm() { const confirmDialog = useConfirmDialog(); return { confirmDialog }; }`,
  );
  const goodConsumer = parseSource(
    "synthetic/GoodConsumer.tsx",
    `export function GoodConsumer() { const vm = useSharedConfirm(); return <div>{vm.confirmDialog.dialog}</div>; }`,
  );
  const badConsumer = parseSource(
    "synthetic/BadConsumer.tsx",
    `export function BadConsumer() { const vm = useSharedConfirm(); return <button onClick={() => vm.confirmDialog.ask({ title: "a", message: "b", onConfirm: () => {} })}>Go</button>; }`,
  );
  const hookConsumersMap = new Map<string, ts.SourceFile>([
    ["synthetic/GoodConsumer.tsx", goodConsumer],
    ["synthetic/BadConsumer.tsx", badConsumer],
  ]);
  const hookFailures = checkConfirmDialogMountInFile(
    "synthetic/useSharedConfirm.ts",
    syntheticHook,
    hookConsumersMap,
    new Map(),
  );
  assert.equal(hookFailures.length, 1, "AST gate must flag when ANY consumer of a use* confirm hook omits .dialog");
  assert.match(hookFailures[0]!, /BadConsumer/);

  const allFiles = listWorkbenchFiles("", [".ts", ".tsx"]);
  const allParsedTsx = new Map<string, ts.SourceFile>();
  const allImportsByFile = new Map<string, Map<string, string>>();

  for (const rel of allFiles) {
    if (rel.endsWith(".tsx")) {
      const sf = parseSource(rel);
      allParsedTsx.set(rel, sf);
      allImportsByFile.set(rel, collectImports(sf, rel));
    }
  }

  const failures: string[] = [];
  let checkedCallers = 0;

  for (const rel of allFiles) {
    if (rel === "components/ConfirmAction.tsx") continue;
    const raw = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
    if (!raw.includes("useConfirmDialog")) continue;
    const sf = allParsedTsx.get(rel) ?? parseSource(rel, raw);
    const fileFailures = checkConfirmDialogMountInFile(rel, sf, allParsedTsx, allImportsByFile);
    checkedCallers += 1;
    failures.push(...fileFailures);
  }

  assert.ok(checkedCallers >= 14, `Expected >= 14 useConfirmDialog caller files, scanned ${checkedCallers}`);
  assert.deepEqual(
    failures,
    [],
    `[AG-13a] P0-1 regression: unmounted useConfirmDialog() detected:\n${failures.map((f) => `  - ${f}`).join("\n")}`,
  );
});

test("[AG-13b] Zero `as any` / `<any>` type assertions across ALL apps/workbench/web/src/**/*.{ts,tsx}", () => {
  const allFiles = listWorkbenchFiles("", [".ts", ".tsx"]);
  assert.ok(allFiles.length >= 400, `Expected >=400 source files, got ${allFiles.length}`);

  const offenders: string[] = [];
  for (const rel of allFiles) {
    const sf = parseSource(rel);
    const visit = (node: ts.Node): void => {
      if (
        (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
        node.type.kind === ts.SyntaxKind.AnyKeyword
      ) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        offenders.push(`  - ${rel}:${pos.line + 1}: ${node.getText(sf)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  assert.deepEqual(
    offenders,
    [],
    `[AG-13b] Forbidden \`as any\` type assertions found:\n${offenders.join("\n")}`,
  );
});

test("[AG-13c] Global empty-catch ratchet across ALL apps/workbench/web/src/**/*.{ts,tsx}", () => {
  const allFiles = listWorkbenchFiles("", [".ts", ".tsx"]);
  const counts = new Map<string, number>();
  let total = 0;

  for (const rel of allFiles) {
    const sf = parseSource(rel);
    let fileCount = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCatchClause(node) && node.block.statements.length === 0) {
        fileCount += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (fileCount > 0) {
      counts.set(rel, fileCount);
      total += fileCount;
    }
  }

  const regressions: string[] = [];
  for (const [rel, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const allowed = AG13_EMPTY_CATCH_BASELINE[rel] ?? 0;
    if (count > allowed) {
      regressions.push(
        allowed === 0
          ? `  - ${rel}: ${count} empty catch block(s) (new unlisted file; baseline is 0)`
          : `  - ${rel}: ${count} > baseline ${allowed} (+${count - allowed})`,
      );
    }
  }

  assert.deepEqual(
    regressions,
    [],
    `[AG-13c] New empty catch {} blocks detected:\n${regressions.join("\n")}\nFix: handle, surface, or log errors instead of adding silent empty catch blocks.`,
  );
  assert.ok(
    total <= AG13_EMPTY_CATCH_MAX_TOTAL,
    `[AG-13c] Global empty-catch total ${total} exceeds locked ceiling ${AG13_EMPTY_CATCH_MAX_TOTAL}`,
  );
});

test("[AG-13d] Global 800-line file ratchet across ALL apps/workbench/web/src/**/*.{ts,tsx}", () => {
  const allFiles = listWorkbenchFiles("", [".ts", ".tsx"]);
  const regressions: string[] = [];

  for (const rel of allFiles) {
    const lineCount = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8").split(/\r?\n/).length;
    if (lineCount <= AG13_800_LINE_LIMIT) continue;
    const legacyMax = AG13_LEGACY_OVER_800_ALLOWLIST[rel];
    if (legacyMax === undefined) {
      regressions.push(`  - ${rel}: ${lineCount} lines (exceeds ${AG13_800_LINE_LIMIT}-line cap; not in legacy allowlist)`);
    } else if (lineCount > legacyMax) {
      regressions.push(`  - ${rel}: ${lineCount} lines > legacy ceiling ${legacyMax} (+${lineCount - legacyMax})`);
    }
  }

  assert.deepEqual(
    regressions,
    [],
    `[AG-13d] 800-line file size ratchet exceeded:\n${regressions.join("\n")}\nFix: split large modules into focused units <= 800 lines.`,
  );
});

test("[AG-13e] CSS custom property integrity: motion tokens & core theme variables defined in styles/", () => {
  const stylesBundle = readWorkbenchStylesBundle();
  const definedVars = new Set<string>();
  for (const m of stylesBundle.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedVars.add(m[1]!);
  }
  for (const m of stylesBundle.matchAll(/@property\s+(--[a-zA-Z0-9_-]+)/g)) {
    definedVars.add(m[1]!);
  }

  // 1) Verify core theme token families exist in styles/
  const requiredCoreTokens = [
    "--surface-0",
    "--surface-1",
    "--surface-2",
    "--text-1",
    "--text-2",
    "--text-3",
    "--border",
    "--border-strong",
    "--node-bg",
    "--node-border",
    "--node-shadow",
    "--fx-motion-scale",
  ];
  const missingCore = requiredCoreTokens.filter((token) => !definedVars.has(token));
  assert.deepEqual(missingCore, [], `[AG-13e] Missing core CSS tokens in styles/: ${missingCore.join(", ")}`);

  // 2) Verify every var(--...) in 02b-motion-and-micro-ui.css is either defined in styles/ OR provides an explicit CSS fallback (for inline-set props like --calcite-shm-text-dur)
  const motionCss = readFileSync(path.join(WORKBENCH_SRC_DIR, "styles/02b-motion-and-micro-ui.css"), "utf8");
  const missingReferenced: string[] = [];
  const corePrefixRe = /^--(surface-|text-|border|node-|fx-)/;

  for (const match of motionCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(,[^)]+)?\)/g)) {
    const token = match[1]!;
    const hasFallback = Boolean(match[2]);
    if (corePrefixRe.test(token) && !definedVars.has(token)) {
      missingReferenced.push(`${token} (core token referenced in 02b-motion-and-micro-ui.css but undefined in styles/)`);
    } else if (!hasFallback && !definedVars.has(token)) {
      missingReferenced.push(`${token} (referenced without fallback in 02b-motion-and-micro-ui.css and undefined in styles/)`);
    }
  }

  assert.deepEqual(
    [...new Set(missingReferenced)],
    [],
    `[AG-13e] Undefined CSS custom properties referenced in 02b-motion-and-micro-ui.css:\n${[...new Set(missingReferenced)].map((v) => `  - ${v}`).join("\n")}`,
  );
});
