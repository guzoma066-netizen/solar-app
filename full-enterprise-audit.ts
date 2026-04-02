import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

type Aggregate =
  | "requests"
  | "movements"
  | "matches"
  | "escrow"
  | "helpers"
  | "unknown";

type Finding = {
  file: string;
  line: number;
  severity: "CRITICAL" | "WARN";
  message: string;
};

type AggregateSection = {
  aggregate: Aggregate;
  files: string[];
  writeMethods: string[];
  compliant: boolean;
  findings: Finding[];
};

type EndpointMapRow = {
  method: string;
  path: string;
  handler: string;
  file: string;
  compliant: "YES" | "NO" | "UNKNOWN";
  notes?: string;
};

const REPO_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(REPO_ROOT, "apps", "backend", "src");
const REPORTS_DIR = path.join(REPO_ROOT, "reports");
const REPORT_PATH = path.join(REPORTS_DIR, "system-integrity-report.md");

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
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
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function rel(p: string) {
  return path.relative(REPO_ROOT, p).replace(/\\/g, "/");
}

function guessAggregate(file: string): Aggregate {
  const n = file.replace(/\\/g, "/");
  if (n.includes("/domain/requests/") || n.includes("/stores/db-request"))
    return "requests";
  if (n.includes("/domain/movements/") || n.includes("/stores/db-movement"))
    return "movements";
  if (n.includes("/domain/matches/") || n.includes("/stores/db-match"))
    return "matches";
  if (n.includes("/domain/escrow/") || n.includes("/stores/db-escrow"))
    return "escrow";
  if (n.includes("/domain/helpers/") || n.includes("/handlers/helpers"))
    return "helpers";
  return "unknown";
}

function extractWriteMethodsFromPorts(src: string): string[] {
  // Heuristic: in ports.ts interfaces, list methods ending in Tx or create/approve/reject etc.
  const methods: string[] = [];
  const re = /\b([a-zA-Z0-9_]+)\s*\([^)]*\)\s*:\s*Promise</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const name = m[1];
    if (
      name.endsWith("Tx") ||
      name.startsWith("create") ||
      name.includes("approve") ||
      name.includes("reject") ||
      name.includes("cancel") ||
      name.includes("release") ||
      name.includes("accept")
    ) {
      methods.push(name);
    }
  }
  return Array.from(new Set(methods)).sort();
}

function scanFileForFindings(file: string, src: string): Finding[] {
  const findings: Finding[] = [];

  const versionedTables = [
    "movements",
    "matches",
    "escrows",
    "requests",
    "requests_v2",
    "helpers",
  ];

  // Strict: reply.send inside idempotent transaction callback
  const callNeedle = "runIdempotentTransaction(";
  let idx = 0;
  while ((idx = src.indexOf(callNeedle, idx)) !== -1) {
    const chunk = src.slice(idx, Math.min(src.length, idx + 4000));
    if (chunk.includes("fn:") && chunk.includes("reply.send(")) {
      findings.push({
        file,
        line: lineOfIndex(src, idx),
        severity: "CRITICAL",
        message: "reply.send inside runIdempotentTransaction fn",
      });
    }
    idx += callNeedle.length;
  }

  // Old wrapper signature leftovers
  {
    const sf = ts.createSourceFile(
      file,
      src,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const hasForbiddenWrapperProp = (
      obj: ts.ObjectLiteralExpression,
    ): boolean => {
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
    };

    const isIdentifierNamed = (
      node: ts.Node | undefined,
      name: string,
    ): boolean => Boolean(node && ts.isIdentifier(node) && node.text === name);

    const getObjectLiteralArg = (
      call: ts.CallExpression,
    ): ts.ObjectLiteralExpression | null => {
      const a0 = call.arguments[0];
      if (a0 && ts.isObjectLiteralExpression(a0)) return a0;
      return null;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (isIdentifierNamed(node.expression, "runIdempotentTransaction")) {
          const obj = getObjectLiteralArg(node);
          if (obj && hasForbiddenWrapperProp(obj)) {
            findings.push({
              file,
              line: lineOfIndex(src, node.getStart(sf)),
              severity: "CRITICAL",
              message: "Old wrapper signature used (pool/idempotencyKey)",
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  // UPDATE without version check
  {
    // Important: avoid truncating the match at the first `id = $n` occurrence.
    // Otherwise `AND version = $n` that appears later (common for multi-line SQL) is missed.
    const updRe =
      /update\s+([a-z_][a-z0-9_]*)[\s\S]{0,800}?where[\s\S]{0,800}?/gi;
    let m: RegExpExecArray | null;
    while ((m = updRe.exec(src))) {
      const table = String(m[1] ?? "").toLowerCase();
      if (!versionedTables.includes(table)) continue;

      const chunk = m[0];
      const whereIdx = chunk.toLowerCase().lastIndexOf("where");
      const whereClause = whereIdx >= 0 ? chunk.slice(whereIdx) : chunk;
      if (!/\bid\s*=\s*\$\d+/i.test(whereClause)) {
        continue;
      }
      if (!/\band\s+version\s*=\s*\$\d+/i.test(whereClause)) {
        findings.push({
          file,
          line: lineOfIndex(src, m.index),
          severity: "CRITICAL",
          message: "UPDATE ... WHERE id=... without AND version=...",
        });
      }
    }
  }

  // Outbox message_key must equal dedupeKey (heuristic: only when code uses object literal with message_key: ...)
  if (/\binsert\s+into\s+outbox\b/i.test(src)) {
    const outboxRe = /message_key\s*:\s*([^,\n}]+)/g;
    let m: RegExpExecArray | null;
    while ((m = outboxRe.exec(src))) {
      const rhs = String(m[1] ?? "").trim();
      if (rhs && rhs !== "dedupeKey") {
        findings.push({
          file,
          line: lineOfIndex(src, m.index),
          severity: "CRITICAL",
          message: "outbox.message_key must be exactly dedupeKey",
        });
      }
    }
  }

  // FOR UPDATE missing (file-level heuristic)
  {
    const hasAnyForUpdate = /\bFOR\s+UPDATE\b/i.test(src);
    const updTableRe = /update\s+([a-z_][a-z0-9_]*)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = updTableRe.exec(src))) {
      const table = String(m[1] ?? "").toLowerCase();
      if (!versionedTables.includes(table)) continue;
      if (!hasAnyForUpdate) {
        findings.push({
          file,
          line: lineOfIndex(src, m.index),
          severity: "CRITICAL",
          message: `UPDATE ${table} without any FOR UPDATE in file (heuristic)`,
        });
      }
      break;
    }
  }

  // Generic updateTx forbidden (except update*DetailsTx)
  const genRe = /\bupdate[A-Za-z0-9_]*Tx\b/g;
  let m: RegExpExecArray | null;
  while ((m = genRe.exec(src))) {
    const name = m[0];
    if (/update[A-Za-z0-9_]*DetailsTx\b/.test(name)) continue;
    findings.push({
      file,
      line: lineOfIndex(src, m.index),
      severity: "CRITICAL",
      message: `Generic update method forbidden: ${name}`,
    });
  }

  // Dedupe key shape check
  const dedupeRe = /dedupeKey\s*=\s*`([^`]+)`/g;
  while ((m = dedupeRe.exec(src))) {
    const template = m[1];
    const segments = template.split(":");
    if (segments.length !== 3) {
      findings.push({
        file,
        line: lineOfIndex(src, m.index),
        severity: "CRITICAL",
        message: `dedupeKey must be id:action:version, saw ${segments.length} segments`,
      });
    }
  }

  return findings;
}

function extractEndpointsFromRoutes(
  file: string,
  src: string,
): EndpointMapRow[] {
  // Heuristic parse of Fastify route registrations:
  // app.post("/path", ..., createXHandler(...))
  const rows: EndpointMapRow[] = [];
  const re =
    /app\.(get|post|put|patch|delete)\(\s*(["'`])([^\2]+?)\2\s*,[\s\S]{0,500}?(create[A-Za-z0-9_]+Handler)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    rows.push({
      method: m[1].toUpperCase(),
      path: m[3],
      handler: m[4],
      file,
      compliant: "UNKNOWN",
    });
  }
  return rows;
}

function markdownEscape(s: string) {
  return s.replace(/\|/g, "\\|");
}

async function main() {
  if (!fs.existsSync(SRC_ROOT)) {
    console.error(`Source root not found: ${SRC_ROOT}`);
    process.exit(2);
  }

  const files = listTsFiles(SRC_ROOT);

  // Aggregate grouping
  const aggregates: Record<Aggregate, AggregateSection> = {
    requests: {
      aggregate: "requests",
      files: [],
      writeMethods: [],
      compliant: true,
      findings: [],
    },
    movements: {
      aggregate: "movements",
      files: [],
      writeMethods: [],
      compliant: true,
      findings: [],
    },
    matches: {
      aggregate: "matches",
      files: [],
      writeMethods: [],
      compliant: true,
      findings: [],
    },
    escrow: {
      aggregate: "escrow",
      files: [],
      writeMethods: [],
      compliant: true,
      findings: [],
    },
    helpers: {
      aggregate: "helpers",
      files: [],
      writeMethods: [],
      compliant: true,
      findings: [],
    },
    unknown: {
      aggregate: "unknown",
      files: [],
      writeMethods: [],
      compliant: true,
      findings: [],
    },
  };

  const endpointRows: EndpointMapRow[] = [];
  const allFindings: Finding[] = [];

  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    const agg = guessAggregate(f);
    aggregates[agg].files.push(f);

    // Ports.ts method lists
    if (f.endsWith("ports.ts")) {
      aggregates[agg].writeMethods.push(...extractWriteMethodsFromPorts(src));
    }

    // Deep scan findings
    const findings = scanFileForFindings(f, src);
    aggregates[agg].findings.push(...findings);
    allFindings.push(...findings);

    // Routes endpoint map
    if (f.replace(/\\/g, "/").includes("/api/routes/")) {
      endpointRows.push(...extractEndpointsFromRoutes(f, src));
    }
  }

  // Compute compliance per aggregate
  for (const a of Object.values(aggregates)) {
    a.writeMethods = Array.from(new Set(a.writeMethods)).sort();
    a.compliant =
      a.findings.filter((x) => x.severity === "CRITICAL").length === 0;
  }

  // Basic endpoint compliance: if handler file has wrapper usage
  for (const row of endpointRows) {
    const handlerName = row.handler;
    // naive mapping: handler name implies file in api/handlers
    const handlerFileGuess = handlerName
      .replace(/^create/, "")
      .replace(/Handler$/, "")
      .replace(/([a-z])([A-Z])/g, "$1-$2")
      .toLowerCase();

    // Try to find an exact handler file containing that function
    const handlerFiles = files.filter(
      (f) =>
        f.replace(/\\/g, "/").includes("/api/handlers/") && f.endsWith(".ts"),
    );

    const found = handlerFiles.find((hf) => {
      const s = fs.readFileSync(hf, "utf8");
      return (
        s.includes(`function ${handlerName}`) ||
        s.includes(`export function ${handlerName}`)
      );
    });

    if (found) {
      row.file = found;
      const s = fs.readFileSync(found, "utf8");
      row.compliant = s.includes("runIdempotentTransaction(") ? "YES" : "NO";
      if (row.compliant === "NO" && row.method !== "GET") {
        row.notes = "Write endpoint without runIdempotentTransaction detected";
      }
    } else {
      // Keep original route file if handler not resolved.
      row.compliant = "UNKNOWN";
      row.notes = `Handler definition not resolved (guess: ${handlerFileGuess})`;
    }

    row.file = row.file;
  }

  ensureDir(REPORTS_DIR);

  const criticalCount = allFindings.filter(
    (f) => f.severity === "CRITICAL",
  ).length;

  const md: string[] = [];
  md.push(`# System Integrity Report`);
  md.push("");
  md.push(
    `Scanned: ${files.length} TypeScript files under \`apps/backend/src\``,
  );
  md.push(`Critical findings: ${criticalCount}`);
  md.push("");

  md.push(`## Per Aggregate Compliance`);
  md.push("");
  md.push(
    `| Aggregate | Compliant | Write Methods (from ports.ts) | Critical Findings |`,
  );
  md.push(`|---|---|---:|---:|`);
  for (const a of [
    aggregates.requests,
    aggregates.movements,
    aggregates.matches,
    aggregates.escrow,
    aggregates.helpers,
  ]) {
    const crit = a.findings.filter((x) => x.severity === "CRITICAL").length;
    md.push(
      `| ${a.aggregate} | ${a.compliant ? "YES" : "NO"} | ${a.writeMethods.length} | ${crit} |`,
    );
  }
  md.push("");

  for (const a of [
    aggregates.requests,
    aggregates.movements,
    aggregates.matches,
    aggregates.escrow,
    aggregates.helpers,
  ]) {
    md.push(`### Aggregate: ${a.aggregate}`);
    md.push("");

    md.push(`**Write methods (ports.ts)**`);
    md.push("");
    if (a.writeMethods.length === 0) {
      md.push(`(none detected)`);
    } else {
      for (const m of a.writeMethods) md.push(`- ${markdownEscape(m)}`);
    }
    md.push("");

    const critFindings = a.findings.filter((f) => f.severity === "CRITICAL");
    md.push(`**Critical findings**`);
    md.push("");
    if (critFindings.length === 0) {
      md.push(`(none)`);
    } else {
      for (const f of critFindings) {
        md.push(
          `- ${markdownEscape(rel(f.file))}:${f.line} — ${markdownEscape(f.message)}`,
        );
      }
    }
    md.push("");
  }

  md.push(`## Endpoint Mapping (heuristic)`);
  md.push("");
  md.push(`| Method | Path | Handler | Wrapper Used | Notes |`);
  md.push(`|---|---|---|---|---|`);
  for (const r of endpointRows.sort((a, b) =>
    `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`),
  )) {
    md.push(
      `| ${r.method} | ${markdownEscape(r.path)} | ${markdownEscape(r.handler)} | ${r.compliant} | ${markdownEscape(r.notes ?? "")} |`,
    );
  }
  md.push("");

  md.push(`## Global Findings (all critical)`);
  md.push("");
  const globalCrit = allFindings.filter((f) => f.severity === "CRITICAL");
  if (globalCrit.length === 0) {
    md.push(`(none)`);
  } else {
    for (const f of globalCrit) {
      md.push(
        `- ${markdownEscape(rel(f.file))}:${f.line} — ${markdownEscape(f.message)}`,
      );
    }
  }
  md.push("");

  fs.writeFileSync(REPORT_PATH, md.join("\n"), "utf8");

  console.log(`Wrote ${rel(REPORT_PATH)}`);

  if (criticalCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
