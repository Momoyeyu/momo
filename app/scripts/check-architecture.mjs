/** Runtime imports must form a DAG. Erased type references still respect process boundaries. */
import ts from "typescript";
import { isBuiltin } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import inventory from "../desktop/packaging/runtime-files.cjs";

const { runtimeFiles, code, declaration } = inventory;
const app = fileURLToPath(new URL("../", import.meta.url));
const extra = ["frontend/src", "harness/src", "plugin-host/src"];
const shared = "desktop/contracts.ts";
const unprivileged = (file) =>
  /^(frontend|contracts)\//.test(file) || file === shared;
const privileged = (name) =>
  isBuiltin(name) ||
  /^(node:|(?:electron|@electron\/remote)(?:$|\/))/.test(name);

function moduleResolver(root, files, report) {
  const projects = new Map();
  const key = (file) => relative(root, file).split(sep).join("/");

  function project(area) {
    if (projects.has(area)) return projects.get(area);
    const config = [
      resolve(root, area, "tsconfig.json"),
      resolve(root, "tsconfig.json"),
    ].find(existsSync);
    let options = {};
    if (config) {
      const input = ts.readConfigFile(config, ts.sys.readFile);
      if (input.error) throw Error("Cannot read " + key(config));
      // Only resolve the project's compiler options, not a second source tree.
      options = ts.parseJsonConfigFileContent(
        input.config,
        { ...ts.sys, readDirectory: () => [] },
        dirname(config),
        undefined,
        config,
      ).options;
    }
    options.moduleResolution ??= ts.ModuleResolutionKind.Bundler;
    options.allowJs = true;
    const result = {
      options,
      cache: ts.createModuleResolutionCache(root, String, options),
    };
    projects.set(area, result);
    return result;
  }

  return (file, specifier, types) => {
    const area = file.split("/")[0];
    const { options, cache } = project(area);
    const origin = resolve(root, file);
    let name = specifier;
    if (name.startsWith("file:")) name = fileURLToPath(name);
    if (name.startsWith("/@fs/")) name = name.slice(4);
    if (name.startsWith("/src/") && area === "frontend")
      name = resolve(root, "frontend", name.slice(1));
    for (const [pattern, paths] of Object.entries(options.paths ?? {})) {
      const [prefix, suffix] = pattern.split("*");
      if (
        suffix === undefined
          ? name !== prefix
          : !name.startsWith(prefix) || !name.endsWith(suffix)
      )
        continue;
      const part =
        suffix === undefined
          ? ""
          : name.slice(prefix.length, name.length - suffix.length);
      if (
        unprivileged(file) &&
        paths.some((path) => privileged(path.replace("*", part)))
      ) {
        report(file + " reaches privileged alias " + specifier);
        return undefined;
      }
    }
    // Use TS resolution for paths/baseUrl, package imports, JS→TS substitution
    // and directory entrypoints. Dependency graphs stop at external packages.
    const found = ts.resolveModuleName(
      name,
      origin,
      options,
      ts.sys,
      cache,
    ).resolvedModule;
    if (!types && found && declaration.test(found.resolvedFileName)) {
      // A neighboring type declaration must not hide an actual JS runtime edge.
      const executable = key(found.resolvedFileName).replace(
        /\.d\.([cm]?)ts$/,
        ".$1js",
      );
      if (files.has(executable)) return executable;
      if (files.has(executable + "x")) return executable + "x";
    }
    if (found) return key(found.resolvedFileName);
    if (name.startsWith(".") || isAbsolute(name))
      return key(resolve(dirname(origin), name));
    return undefined;
  };
}

function checkBoundary(file, target, report) {
  const [location, domain] = file.split("/");
  const [other, area, entry, nested] = target.split("/");
  if (location !== other && other !== "contracts") {
    report(file + " crosses a process boundary into " + target);
  } else if (
    location === "desktop" &&
    other === "desktop" &&
    area !== domain &&
    target !== shared
  ) {
    report(file + " crosses a desktop boundary into " + target);
  } else if (
    location === "core" &&
    other === "core" &&
    domain !== area &&
    entry &&
    (nested || !/^index(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry))
  ) {
    report(file + " bypasses the domain API of " + target);
  }
}

function scan(ast, inspect, opaque) {
  const loaders = new Set(["require"]);
  function isLoader(call) {
    if (!call) return false;
    if (ts.isIdentifier(call)) return loaders.has(call.text);
    if (
      ts.isPropertyAccessExpression(call) &&
      ts.isIdentifier(call.expression)
    ) {
      return (
        (call.expression.text === "module" && call.name.text === "require") ||
        (call.expression.text === "process" &&
          call.name.text === "getBuiltinModule")
      );
    }
    return call.kind === ts.SyntaxKind.ImportKeyword;
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const literal = node.moduleSpecifier;
      if (literal && ts.isStringLiteral(literal)) {
        const clause = node.importClause ?? node;
        const named = clause.namedBindings ?? clause.exportClause;
        const onlyTypes =
          clause.isTypeOnly ||
          (!clause.name &&
            named?.elements?.length &&
            named.elements.every((item) => item.isTypeOnly));
        inspect(literal.text, onlyTypes);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const literal = node.moduleReference.expression;
      if (ts.isStringLiteralLike(literal))
        inspect(literal.text, node.isTypeOnly);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isLoader(node.initializer)
    ) {
      loaders.add(node.name.text);
    } else if (ts.isCallExpression(node) && isLoader(node.expression)) {
      const source = node.arguments[0];
      if (source && ts.isStringLiteralLike(source)) inspect(source.text, false);
      else opaque();
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      inspect(node.argument.literal.text, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

function checkCycles(graph, report) {
  const done = new Set();
  const stack = [];
  function visit(file) {
    if (done.has(file)) return;
    const earlier = stack.indexOf(file);
    if (earlier >= 0) {
      report("Runtime cycle: " + [...stack.slice(earlier), file].join(" → "));
      return;
    }
    stack.push(file);
    for (const dependency of graph.get(file)) visit(dependency);
    stack.pop();
    done.add(file);
  }
  for (const file of graph.keys()) visit(file);
}

export function checkArchitecture(root = app) {
  const files = runtimeFiles(root, extra);
  const errors = new Set();
  const report = (message) => errors.add(message);
  const resolveTarget = moduleResolver(root, files, report);
  const graph = new Map();

  for (const file of files) {
    const edges = new Set();
    graph.set(file, edges);
    const ast = ts.createSourceFile(
      file,
      readFileSync(resolve(root, file), "utf8"),
      ts.ScriptTarget.Latest,
    );
    const inspect = (source, types) => {
      // Keep leading #package-import aliases while removing loader flags.
      const name = source
        .replace(/(?!^)[?#].*$/, "")
        .replaceAll("\\", "/")
        .replace(/^\/@id\//, "");
      if (unprivileged(file) && privileged(name)) {
        report(file + " reaches privileged package " + source);
        return;
      }
      const target = resolveTarget(file, name, types);
      if (!target) {
        if (/^(#|@\/|~\/)/.test(name))
          report(file + " uses an unresolved alias " + source);
        return;
      }
      if (target.split("/").includes("node_modules")) {
        if (
          unprivileged(file) &&
          privileged(target.split("node_modules/").at(-1))
        )
          report(file + " reaches privileged package " + source);
        return;
      }
      checkBoundary(file, target, report);
      if (!files.has(target)) {
        // Pi vendor sources are verified separately. They are not application domains.
        if (code.test(target) && !target.startsWith("harness/vendor/"))
          report(
            file + " references code outside the runtime inventory: " + target,
          );
        return;
      }
      if (!types && !declaration.test(file) && !declaration.test(target))
        edges.add(target);
    };
    scan(ast, inspect, () => {
      // Only composition code loads external entrypoints selected at runtime.
      if (unprivileged(file) || /^core\/[^/]+\//.test(file))
        report(file + " uses a nonliteral module specifier");
    });
  }
  checkCycles(graph, report);
  return { count: files.size, errors: [...errors] };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { count, errors } = checkArchitecture();
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Runtime modules checked:", count);
  }
}
