import * as fs from "fs";
import * as path from "path";
import ts from "typescript";

type Severity = "CRITICAL" | "WARN";

type ViolationType =
  | "REPLY_SEND_IN_TRANSACTION"
  | "OLD_WRAPPER_SIGNATURE"
  | "MISSING_VERSION_CHECK"
  | "STATE_MACHINE_ALIGNMENT"
  | "MISSING_SELECT_FOR_UPDATE"
  | "BAD_DEDUPE_KEY"
  | "GENERIC_UPDATE_TX_FORBIDDEN"
  | "WRITE_ENDPOINT_WITHOUT_IDEMPOTENCY_WRAPPER"
  | "IDEMPOTENCY_MIDDLEWARE_USAGE";

type Violation = {
  file: string;
  line: number;
  type: ViolationType;
  severity: Severity;
  message?: string;
  autoFixed?: boolean;
};

type Report = {
  summary: {
    filesScanned: number;
    violations: number;
    autoFixed: number;
    critical: number;
  };
  violations: Array<{
    file: string;
    line: number;
    type: ViolationType;
    severity: Severity;
    message?: string;
  }>;
};

const REPO_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(REPO_ROOT, "apps", "backend", "src");
const REPORTS_DIR = path.join(REPO_ROOT, "reports");
const REPORT_PATH = path.join(REPORTS_DIR, "enterprise-audit.json");

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function detectWriteEndpointWithoutIdempotencyWrapper(
  file: string,
  src: string,
  handlerWrapperIndex: Map<string, boolean>,
): Violation[] {
  const v: Violation[] = [];

  // Scope: only route registration files.
  const normalized = file.replace(/\\/g, "/");
  if (!normalized.includes("/api/routes/")) return v;

  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const writeMethods = new Set(["post", "put", "patch", "delete"]);

  function isWriteRouteCall(node: ts.CallExpression): boolean {
    const expr = node.expression;
    if (!ts.isPropertyAccessExpression(expr)) return false;
    const method = expr.name.text;
    if (!writeMethods.has(method)) return false;
    return true;
  }

  function getStringLiteralArg(
    node: ts.CallExpression,
    index: number,
  ): string | null {
    const arg = node.arguments[index];
    if (!arg) return null;
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      return arg.text;
    }
    return null;
  }

  function isInlineHandler(
    node: ts.Node,
  ): node is ts.ArrowFunction | ts.FunctionExpression {
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
  }

  function inlineHandlerHasWrapper(
    fn: ts.ArrowFunction | ts.FunctionExpression,
  ): boolean {
    return fn.getText(sf).includes("runIdempotentTransaction(");
  }

  function getHandlerIdentifier(node: ts.CallExpression): string | null {
    // Fastify route signature variants:
    // app.post(path, opts?, handler)
    // We consider last argument as handler when it's an identifier or call expression like createXHandler(deps)
    if (node.arguments.length < 2) return null;
    const last = node.arguments[node.arguments.length - 1];
    if (ts.isIdentifier(last)) return last.text;
    if (ts.isCallExpression(last)) {
      const callee = last.expression;
      if (ts.isIdentifier(callee)) return callee.text;
    }
    return null;
  }

  function shouldIgnoreRoute(path: string | null): boolean {
    if (!path) return true;
    // Auth endpoints are intentionally not idempotent-wrapped.
    if (path.startsWith("/auth/")) return true;
    return false;
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && isWriteRouteCall(node)) {
      const routePath = getStringLiteralArg(node, 0);
      if (shouldIgnoreRoute(routePath)) {
        // ignore
      } else {
        const lastArg = node.arguments[node.arguments.length - 1];
        if (lastArg && isInlineHandler(lastArg)) {
          if (!inlineHandlerHasWrapper(lastArg)) {
            v.push({
              file,
              line: lineOfIndex(src, lastArg.getStart(sf)),
              type: "WRITE_ENDPOINT_WITHOUT_IDEMPOTENCY_WRAPPER",
              severity: "CRITICAL",
              message:
                "Inline write route handler missing runIdempotentTransaction wrapper",
            });
          }
          // Inline handler fully validated here.
          return;
        }

        const handlerName = getHandlerIdentifier(node);
        if (!handlerName) {
          v.push({
            file,
            line: lineOfIndex(src, node.getStart(sf)),
            type: "WRITE_ENDPOINT_WITHOUT_IDEMPOTENCY_WRAPPER",
            severity: "CRITICAL",
            message:
              "Write route registered without a resolvable handler identifier (cannot verify runIdempotentTransaction usage)",
          });
        } else {
          const isWrapped = handlerWrapperIndex.get(handlerName);
          if (isWrapped !== true) {
            v.push({
              file,
              line: lineOfIndex(src, node.getStart(sf)),
              type: "WRITE_ENDPOINT_WITHOUT_IDEMPOTENCY_WRAPPER",
              severity: "CRITICAL",
              message:
                typeof isWrapped === "boolean"
                  ? `Write endpoint handler ${handlerName} does not use runIdempotentTransaction`
                  : `Write endpoint handler ${handlerName} not found in handler index (cannot verify runIdempotentTransaction usage)`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return v;
}

function buildHandlerWrapperIndex(files: string[]): Map<string, boolean> {
  const idx = new Map<string, boolean>();
  for (const f of files) {
    const normalized = f.replace(/\\/g, "/");
    if (!normalized.includes("/api/handlers/")) continue;
    const src = fs.readFileSync(f, "utf8");
    const sf = ts.createSourceFile(
      f,
      src,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    function visit(node: ts.Node) {
      if (ts.isFunctionDeclaration(node)) {
        const isExported =
          Array.isArray(node.modifiers) &&
          node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        const name = node.name?.text;
        if (isExported && name && name.startsWith("create")) {
          const text = node.getText(sf);
          idx.set(name, text.includes("runIdempotentTransaction("));
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  return idx;
}

function detectIdempotencyMiddlewareUsage(
  file: string,
  src: string,
): Violation[] {
  const v: Violation[] = [];
  const normalized = file.replace(/\\/g, "/");

  // Allow the definition module itself.
  if (normalized.endsWith("/api/middleware/idempotency.ts")) return v;

  if (!src.includes("createIdempotencyHooks")) return v;

  v.push({
    file,
    line: lineOfIndex(src, src.indexOf("createIdempotencyHooks")),
    type: "IDEMPOTENCY_MIDDLEWARE_USAGE",
    severity: "CRITICAL",
    message:
      "createIdempotencyHooks usage/import detected; idempotency middleware is forbidden (single idempotency system policy)",
  });
  return v;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    for (const e of entries) {
      const abs = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(abs);
      } else if (e.isFile() && e.name.endsWith(".ts")) {
        out.push(abs);
      }
    }
  }
  return out;
}

function lineOfIndex(text: string, index: number): number {
  // 1-indexed
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findAllIndices(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let idx = 0;
  while (true) {
    const next = haystack.indexOf(needle, idx);
    if (next === -1) return out;
    out.push(next);
    idx = next + needle.length;
  }
}

function detectReplySendInsideTransaction(
  file: string,
  src: string,
): Violation[] {
  const v: Violation[] = [];
  // Heuristic: within same fn object literal, contains both "fn:" and "reply.send"
  // We approximate by scanning each runIdempotentTransaction({...}) substring.
  const callNeedle = "runIdempotentTransaction(";
  for (const startIdx of findAllIndices(src, callNeedle)) {
    const slice = src.slice(startIdx, Math.min(src.length, startIdx + 4000));
    if (!slice.includes("fn:")) continue;
    const endIdx = slice.indexOf(");");
    const chunk = endIdx === -1 ? slice : slice.slice(0, endIdx + 2);
    if (chunk.includes("reply.send(")) {
      v.push({
        file,
        line: lineOfIndex(src, startIdx),
        type: "REPLY_SEND_IN_TRANSACTION",
        severity: "CRITICAL",
        message: "reply.send inside runIdempotentTransaction fn",
      });
    }
  }
  return v;
}

function detectStateMachineAlignment(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  function uniqSorted(xs: string[]): string[] {
    return Array.from(new Set(xs)).sort();
  }

  function collectCodeStatusChecks(
    fnNode: ts.Node,
  ): Array<{ status: string; pos: number }> {
    const found: Array<{ status: string; pos: number }> = [];
    function walk(n: ts.Node) {
      // Match: <expr>.status === "X" or "X" === <expr>.status
      if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
      ) {
        const left = n.left;
        const right = n.right;

        const isStatusAccess = (x: ts.Expression) =>
          ts.isPropertyAccessExpression(x) && x.name.text === "status";

        const literalValue = (x: ts.Expression): string | null => {
          if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) {
            return x.text;
          }
          return null;
        };

        if (isStatusAccess(left)) {
          const lit = literalValue(right);
          if (lit) found.push({ status: lit, pos: n.getStart(sf) });
        } else if (isStatusAccess(right)) {
          const lit = literalValue(left);
          if (lit) found.push({ status: lit, pos: n.getStart(sf) });
        }
      }

      ts.forEachChild(n, walk);
    }
    walk(fnNode);
    return found;
  }

  function collectSqlWhereStatuses(fnText: string): string[] {
    const out: string[] = [];
    // Look for UPDATE ... WHERE ... status = 'X' (single-quoted, typical SQL)
    const re =
      /update\s+[a-z_][a-z0-9_]*[\s\S]{0,1200}?where[\s\S]{0,1200}?\bstatus\s*=\s*'([A-Z_]+)'/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(fnText))) {
      const s = String(m[1] ?? "").trim();
      if (s) out.push(s);
    }
    return uniqSorted(out);
  }

  function checkFunctionLike(node: ts.Node, nameHint: string) {
    const codeChecks = collectCodeStatusChecks(node);
    const codeStatuses = uniqSorted(codeChecks.map((x) => x.status));
    const fnText = node.getText(sf);
    const sqlStatuses = collectSqlWhereStatuses(fnText);

    // Only enforce when BOTH sides declare expectations.
    if (codeStatuses.length === 0 || sqlStatuses.length === 0) return;

    const same =
      codeStatuses.length === sqlStatuses.length &&
      codeStatuses.every((x, i) => x === sqlStatuses[i]);
    if (!same) {
      const pos = codeChecks[0]?.pos ?? node.getStart(sf);
      v.push({
        file,
        line: lineOfIndex(src, pos),
        type: "STATE_MACHINE_ALIGNMENT",
        severity: "CRITICAL",
        message: `STATE_MACHINE_ALIGNMENT mismatch in ${nameHint}: code expects [${codeStatuses.join(
          ", ",
        )}] but SQL WHERE enforces [${sqlStatuses.join(", ")}]`,
      });
    }
  }

  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.body) {
      checkFunctionLike(node, node.name?.text ?? "<anonymous fn>");
    } else if (ts.isMethodDeclaration(node) && node.body) {
      const classDecl =
        node.parent && ts.isClassLike(node.parent) ? node.parent : null;
      const className =
        classDecl &&
        (classDecl as any).name &&
        ts.isIdentifier((classDecl as any).name)
          ? String(((classDecl as any).name as ts.Identifier).text)
          : "<class>";
      const methodName =
        node.name && ts.isIdentifier(node.name) ? node.name.text : "<method>";
      checkFunctionLike(node, `${className}.${methodName}`);
    } else if (ts.isArrowFunction(node) && node.body) {
      // Skip: too many anonymous arrow fns, and mapping them is noisy. We only enforce on named fns/methods.
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  return v;
}

function detectOldWrapperSignature(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  function hasForbiddenWrapperProp(obj: ts.ObjectLiteralExpression): boolean {
    for (const p of obj.properties) {
      if (ts.isPropertyAssignment(p)) {
        const name = p.name;
        if (
          ts.isIdentifier(name) &&
          (name.text === "pool" || name.text === "idempotencyKey")
        ) {
          return true;
        }
      }
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === "pool") {
        return true;
      }
    }
    return false;
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      if (isIdentifierNamed(node.expression, "runIdempotentTransaction")) {
        const obj = getObjectLiteralArg(node);
        if (obj && hasForbiddenWrapperProp(obj)) {
          v.push({
            file,
            line: lineOfIndex(src, node.getStart(sf)),
            type: "OLD_WRAPPER_SIGNATURE",
            severity: "CRITICAL",
            message:
              "runIdempotentTransaction called with old signature (pool/idempotencyKey)",
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return v;
}

type FixResult = {
  updated: string;
  fixed: number;
  fixes: Array<{ line: number; message: string }>;
};

function isIdentifierNamed(node: ts.Node | undefined, name: string): boolean {
  return !!node && ts.isIdentifier(node) && node.text === name;
}

function getObjectLiteralArg(
  node: ts.CallExpression,
): ts.ObjectLiteralExpression | null {
  if (node.arguments.length !== 1) return null;
  const arg = node.arguments[0];
  if (!ts.isObjectLiteralExpression(arg)) return null;
  return arg;
}

function objectLiteralHasOldWrapperProps(
  obj: ts.ObjectLiteralExpression,
): boolean {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = prop.name;
      if (
        ts.isIdentifier(name) &&
        (name.text === "pool" || name.text === "idempotencyKey")
      ) {
        return true;
      }
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === "pool") return true;
    }
  }
  return false;
}

function rewriteOldWrapperObjectLiteral(
  obj: ts.ObjectLiteralExpression,
): ts.ObjectLiteralExpression {
  // Transform:
  // - idempotencyKey -> key
  // - pool (property or shorthand) removed (pool is used for db.connect wrapper)
  const newProps: ts.ObjectLiteralElementLike[] = [];

  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = prop.name;
      if (ts.isIdentifier(name) && name.text === "pool") {
        continue;
      }
      if (ts.isIdentifier(name) && name.text === "idempotencyKey") {
        newProps.push(
          ts.factory.createPropertyAssignment(
            ts.factory.createIdentifier("key"),
            prop.initializer,
          ),
        );
        continue;
      }
      newProps.push(prop);
      continue;
    }

    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "pool") {
      continue;
    }

    newProps.push(prop);
  }

  // Ensure db is present (canonical signature)
  const hasDb = newProps.some(
    (p) =>
      ts.isPropertyAssignment(p) &&
      ts.isIdentifier(p.name) &&
      p.name.text === "db",
  );
  if (!hasDb) {
    newProps.unshift(
      ts.factory.createPropertyAssignment(
        ts.factory.createIdentifier("db"),
        ts.factory.createIdentifier("db"),
      ),
    );
  }

  // Ensure scope+key exist? We do not invent them; we only rewrite when they exist.
  return ts.factory.createObjectLiteralExpression(newProps, true);
}

function autoFixOldWrapperSignature(file: string, src: string): FixResult {
  // Safe codemod (statement-level only):
  // Rewrite ONLY patterns like:
  //   const txRes = await runIdempotentTransaction({ pool, scope, idempotencyKey, fn })
  // into:
  //   const db = await pool.connect();
  //   try { const txRes = await runIdempotentTransaction({ db, scope, key, fn }); ... } finally { db.release(); }
  //
  // This is intentionally conservative. Any remaining violations will fail.

  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  let fixed = 0;
  const fixes: Array<{ line: number; message: string }> = [];

  function transformStatement(stmt: ts.Statement): ts.Statement[] {
    // Match: const X = await runIdempotentTransaction({...old...});
    if (!ts.isVariableStatement(stmt)) return [stmt];
    if (stmt.declarationList.declarations.length !== 1) return [stmt];
    const decl = stmt.declarationList.declarations[0];
    if (!decl.initializer) return [stmt];
    if (!ts.isAwaitExpression(decl.initializer)) return [stmt];
    const awaited = decl.initializer.expression;
    if (!ts.isCallExpression(awaited)) return [stmt];
    if (!isIdentifierNamed(awaited.expression, "runIdempotentTransaction"))
      return [stmt];

    const obj = getObjectLiteralArg(awaited);
    if (!obj) return [stmt];
    if (!objectLiteralHasOldWrapperProps(obj)) return [stmt];

    // Verify we can use `pool.connect()`; require that old object contains pool or pool: <expr>
    let poolExpr: ts.Expression | null = null;
    for (const prop of obj.properties) {
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "pool") {
        poolExpr = ts.factory.createIdentifier("pool");
      } else if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "pool"
      ) {
        poolExpr = prop.initializer;
      }
    }
    if (!poolExpr) return [stmt];

    const line = lineOfIndex(src, stmt.getStart(sf));

    const dbDecl = ts.factory.createVariableStatement(
      undefined,
      ts.factory.createVariableDeclarationList(
        [
          ts.factory.createVariableDeclaration(
            ts.factory.createIdentifier("db"),
            undefined,
            undefined,
            ts.factory.createAwaitExpression(
              ts.factory.createCallExpression(
                ts.factory.createPropertyAccessExpression(poolExpr, "connect"),
                undefined,
                [],
              ),
            ),
          ),
        ],
        ts.NodeFlags.Const,
      ),
    );

    const newObj = rewriteOldWrapperObjectLiteral(obj);
    const newAwait = ts.factory.createAwaitExpression(
      ts.factory.createCallExpression(awaited.expression, undefined, [newObj]),
    );
    const newDecl = ts.factory.updateVariableDeclaration(
      decl,
      decl.name,
      decl.exclamationToken,
      decl.type,
      newAwait,
    );
    const newStmt = ts.factory.updateVariableStatement(
      stmt,
      stmt.modifiers,
      ts.factory.updateVariableDeclarationList(stmt.declarationList, [newDecl]),
    );

    const tryBlock = ts.factory.createBlock([newStmt], true);
    const finallyBlock = ts.factory.createBlock(
      [
        ts.factory.createExpressionStatement(
          ts.factory.createCallExpression(
            ts.factory.createPropertyAccessExpression(
              ts.factory.createIdentifier("db"),
              "release",
            ),
            undefined,
            [],
          ),
        ),
      ],
      true,
    );
    const tryStmt = ts.factory.createTryStatement(
      tryBlock,
      undefined,
      finallyBlock,
    );

    fixed += 1;
    fixes.push({
      line,
      message:
        "Rewrote old runIdempotentTransaction signature into db connect + try/finally wrapper",
    });

    return [dbDecl, tryStmt];
  }

  const outStatements: ts.Statement[] = [];
  for (const stmt of sf.statements) {
    // Only transform top-level statements; deeper block rewriting is out of scope for safety.
    outStatements.push(...transformStatement(stmt));
  }

  if (fixed === 0) {
    return { updated: src, fixed: 0, fixes: [] };
  }

  const updatedSf = ts.factory.updateSourceFile(sf, outStatements);
  const updated = printer.printFile(updatedSf);
  return { updated, fixed, fixes };
}

function detectNonVersionedUpdate(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  // Scope to aggregate tables that are versioned.
  const versionedTables = [
    "movements",
    "matches",
    "escrows",
    "requests",
    "requests_v2",
    "helpers",
  ];

  // Heuristic: look at SQL strings containing UPDATE on versioned tables with a WHERE id = ... clause
  // but missing an optimistic lock in the WHERE clause.
  //
  // Important: `version = version + 1` in SET is NOT a version guard.
  //
  // NOTE: The previous regex ended the match at the first `id = $n` occurrence, which caused
  // false positives when the `AND version = $n` predicate appeared AFTER the `id` predicate
  // (common when formatting multi-line SQL).
  const re = /update\s+([a-z_][a-z0-9_]*)[\s\S]{0,800}?where[\s\S]{0,800}?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const table = String(m[1] ?? "").toLowerCase();
    if (!versionedTables.includes(table)) {
      continue;
    }
    const chunk = m[0];
    const whereIdx = chunk.toLowerCase().lastIndexOf("where");
    const whereClause = whereIdx >= 0 ? chunk.slice(whereIdx) : chunk;
    // Only consider this a candidate if the WHERE clause targets a single row by id.
    if (!/\bid\s*=\s*\$\d+/i.test(whereClause)) {
      continue;
    }
    // Require an explicit optimistic-lock predicate `AND version = $n` anywhere in the WHERE clause.
    if (!/\band\s+version\s*=\s*\$\d+/i.test(whereClause)) {
      v.push({
        file,
        line: lineOfIndex(src, m.index),
        type: "MISSING_VERSION_CHECK",
        severity: "CRITICAL",
        message: "UPDATE ... WHERE id=... without AND version=...",
      });
    }
  }
  return v;
}

function detectMissingSelectForUpdate(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  const versionedTables = [
    "movements",
    "matches",
    "escrows",
    "requests",
    "requests_v2",
    "helpers",
  ];

  const hasAnyForUpdate = /\bFOR\s+UPDATE\b/i.test(src);

  // Only flag if the file updates a versioned aggregate table AND there is no FOR UPDATE at all.
  // (Statement-level row-lock validation is handled in the full audit report; this enforcer remains conservative.)
  const updRe = /update\s+([a-z_][a-z0-9_]*)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = updRe.exec(src))) {
    const table = String(m[1] ?? "").toLowerCase();
    if (!versionedTables.includes(table)) continue;
    if (!hasAnyForUpdate) {
      v.push({
        file,
        line: lineOfIndex(src, m.index),
        type: "MISSING_SELECT_FOR_UPDATE",
        severity: "CRITICAL",
        message: `UPDATE ${table} without any FOR UPDATE in file`,
      });
      // One per file is enough; keep noise down.
      break;
    }
  }
  return v;
}

function detectBadDedupeKeys(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  // Enforce dedupeKey pattern `${id}:${action}:${version}`
  // Heuristic: find `dedupeKey` template literals and ensure they have 3 segments.
  const re = /dedupeKey\s*=\s*`([^`]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const template = m[1];
    const segments = template.split(":");
    if (segments.length !== 3) {
      v.push({
        file,
        line: lineOfIndex(src, m.index),
        type: "BAD_DEDUPE_KEY",
        severity: "CRITICAL",
        message: `dedupeKey must be 3 segments (id:action:version), saw ${segments.length}`,
      });
    }
  }

  // Heuristic: outbox message_key should match dedupeKey identifier.
  // Only apply this check in files that appear to insert into outbox.
  if (/\binsert\s+into\s+outbox\b/i.test(src)) {
    const outboxRe = /message_key\s*:\s*([^,\n}]+)/g;
    while ((m = outboxRe.exec(src))) {
      const rhs = String(m[1] ?? "").trim();
      // Require direct use of the `dedupeKey` identifier.
      if (rhs && rhs !== "dedupeKey") {
        v.push({
          file,
          line: lineOfIndex(src, m.index),
          type: "BAD_DEDUPE_KEY",
          severity: "CRITICAL",
          message: "outbox.message_key must be exactly dedupeKey",
        });
      }
    }
  }

  return v;
}

function detectIllegalGenericUpdateTx(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  const re = /\bupdate[A-Za-z0-9_]*Tx\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const name = m[0];
    if (/update[A-Za-z0-9_]*DetailsTx\b/.test(name)) continue;
    v.push({
      file,
      line: lineOfIndex(src, m.index),
      type: "GENERIC_UPDATE_TX_FORBIDDEN",
      severity: "CRITICAL",
      message: `Generic update method forbidden: ${name}`,
    });
  }
  return v;
}

function toReport(violations: Violation[], filesScanned: number): Report {
  const critical = violations.filter((x) => x.severity === "CRITICAL").length;
  const autoFixed = violations.filter((x) => x.autoFixed).length;

  return {
    summary: {
      filesScanned,
      violations: violations.length,
      autoFixed,
      critical,
    },
    violations: violations.map((x) => ({
      file: path.relative(REPO_ROOT, x.file).replace(/\\/g, "/"),
      line: x.line,
      type: x.type,
      severity: x.severity,
      message: x.message,
    })),
  };
}

async function main() {
  if (!fs.existsSync(SRC_ROOT)) {
    console.error(`Source root not found: ${SRC_ROOT}`);
    process.exit(2);
  }

  const files = listTsFiles(SRC_ROOT);
  const handlerWrapperIndex = buildHandlerWrapperIndex(files);
  const violations: Violation[] = [];

  for (const f of files) {
    const original = fs.readFileSync(f, "utf8");

    // Auto-fix pass (safe-only)
    const fix = autoFixOldWrapperSignature(f, original);
    let current = fix.updated;
    if (fix.fixed > 0 && current !== original) {
      fs.writeFileSync(f, current, "utf8");
      for (const one of fix.fixes) {
        violations.push({
          file: f,
          line: one.line,
          type: "OLD_WRAPPER_SIGNATURE",
          severity: "WARN",
          message: one.message,
          autoFixed: true,
        });
      }
    }

    // Re-read in case we wrote
    current = current;

    violations.push(...detectReplySendInsideTransaction(f, original));
    violations.push(...detectOldWrapperSignature(f, original));
    violations.push(...detectNonVersionedUpdate(f, original));
    violations.push(...detectStateMachineAlignment(f, original));
    violations.push(...detectMissingSelectForUpdate(f, original));
    violations.push(...detectBadDedupeKeys(f, original));
    violations.push(...detectIllegalGenericUpdateTx(f, original));
    violations.push(...detectIdempotencyMiddlewareUsage(f, original));
    violations.push(
      ...detectWriteEndpointWithoutIdempotencyWrapper(
        f,
        original,
        handlerWrapperIndex,
      ),
    );
  }

  ensureDir(REPORTS_DIR);
  const report = toReport(violations, files.length);
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");

  const remainingCritical = violations.filter(
    (x) => x.severity === "CRITICAL",
  ).length;

  console.log(
    JSON.stringify(
      {
        report: path.relative(REPO_ROOT, REPORT_PATH).replace(/\\/g, "/"),
        ...report.summary,
      },
      null,
      2,
    ),
  );

  if (remainingCritical > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
