/** Runtime imports, including literal dynamic imports, must form a DAG.
 * Type references are erased, but still have to respect process boundaries. */
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const folders = [
  "core",
  "contracts",
  "desktop/main",
  "desktop/preload",
  "frontend/src",
  "harness/src",
  "plugin-host/src",
];
const errors = [];
const graph = new Map();
const key = (path) => relative(app, path).split(sep).join("/");
const roots = folders.map((name) => resolve(app, name));
const files = new Set(["desktop/contracts.ts"]);
for (const root of roots) {
  for (const entry of readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.(tsx?|[cm]?js)$/.test(entry.name)) continue;
    const name = key(resolve(entry.parentPath, entry.name));
    if (!/(^|\/)(tests?|__tests__|fixtures)\/|\.(test|spec)\./.test(name))
      files.add(name);
  }
}

function lookup(file, source) {
  const name = key(resolve(app, dirname(file), source));
  for (const suffix of [
    "",
    ".ts",
    ".tsx",
    ".d.ts",
    ".mjs",
    ".js",
    "/index.ts",
    "/index.tsx",
    "/index.mjs",
  ]) {
    if (files.has(name + suffix)) return name + suffix;
  }
  return undefined;
}

function inspect(file, source, types) {
  if (!source.startsWith(".")) {
    if (
      (file.startsWith("frontend/") || file.startsWith("contracts/")) &&
      /^(electron($|\/)|node:)/.test(source)
    )
      errors.push(file + " reaches privileged package " + source);
    return;
  }
  const target = lookup(file, source);
  if (!target) return;
  const [location, domain] = file.split("/");
  const [other, area] = target.split("/");
  if (location !== other && other !== "contracts")
    errors.push(file + " crosses a process boundary into " + target);
  if (
    location === "desktop" &&
    other === "desktop" &&
    area !== domain &&
    target !== "desktop/contracts.ts"
  )
    errors.push(file + " crosses a desktop boundary into " + target);
  if (
    location === "core" &&
    other === "core" &&
    domain !== area &&
    target.split("/").length > 2 &&
    !target.endsWith("/index.ts")
  )
    errors.push(file + " bypasses the domain API of " + target);
  if (!types && !file.endsWith(".d.ts") && !target.endsWith(".d.ts"))
    graph.get(file).add(target);
}

for (const file of files) {
  graph.set(file, new Set());
  const content = readFileSync(resolve(app, file), "utf8");
  const ast = ts.createSourceFile(file, content, ts.ScriptTarget.Latest);
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const literal = node.moduleSpecifier;
      if (literal && ts.isStringLiteral(literal)) {
        const clause = node.importClause ?? node;
        const named = clause.namedBindings ?? clause.exportClause;
        const onlyTypes =
          !!clause.isTypeOnly ||
          (!clause.name &&
            named?.elements?.length > 0 &&
            named.elements.every((item) => item.isTypeOnly));
        inspect(file, literal.text, onlyTypes);
      }
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      inspect(file, node.arguments[0].text, false);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      inspect(file, node.argument.literal.text, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

const done = new Set();
const stack = [];
function visit(file) {
  if (done.has(file)) return;
  const earlier = stack.indexOf(file);
  if (earlier >= 0) {
    errors.push(
      "Runtime cycle: " + [...stack.slice(earlier), file].join(" → "),
    );
    return;
  }
  stack.push(file);
  for (const dependency of graph.get(file)) visit(dependency);
  stack.pop();
  done.add(file);
}
for (const file of files) visit(file);
if (errors.length) {
  console.error([...new Set(errors)].join("\n"));
  process.exitCode = 1;
} else {
  console.log("Runtime modules checked:", files.size);
}
