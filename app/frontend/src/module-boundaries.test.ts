import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative, sep } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

const sourceRoot = resolve(import.meta.dirname);

function importsOf(file: string) {
  const imports: string[] = [];
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      const onlyTypeBindings = !node.importClause?.name && bindings && ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 && bindings.elements.every(binding => binding.isTypeOnly);
      if (!onlyTypeBindings) imports.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      imports.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

test.each([
  ['services', 'chat'],
  ['components', 'pages'],
  ['features', 'pages'],
])('%s has no runtime dependency on %s', (consumer, caller) => {
  const directory = resolve(sourceRoot, consumer);
  const violations = [];
  for (const name of readdirSync(directory, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(name) || /(?:\.test|\.d)\.tsx?$/.test(name)) continue;
    const file = resolve(directory, name);
    for (const specifier of importsOf(file)) {
      if (!specifier.startsWith('.')) continue;
      const target = relative(sourceRoot, resolve(dirname(file), specifier));
      if (target.split(sep)[0] === caller) violations.push(`${relative(sourceRoot, file)} → ${target}`);
    }
  }
  expect(violations).toEqual([]);
});
