"""All local imports count, including lazily executed service imports."""

import ast
from graphlib import TopologicalSorter
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "app"


def module(path):
    return ".".join(("app", *path.relative_to(SOURCE).with_suffix("").parts)).removesuffix(".__init__")


def dependencies(path):
    package = ("app", *path.relative_to(SOURCE).parent.parts)
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"), filename=str(path))):
        if isinstance(node, ast.ImportFrom):
            base = list(package[: len(package) - node.level + 1]) if node.level else []
            if node.module:
                base.extend(node.module.split("."))
            yield ".".join(base)
            for entry in node.names:
                yield ".".join((*base, entry.name))
        elif isinstance(node, ast.Import):
            for entry in node.names:
                yield entry.name


def test_application_boundaries():
    files = {module(path): path for path in SOURCE.rglob("*.py")}
    graph = {}
    for name, path in files.items():
        imports = set(dependencies(path)) & files.keys()
        imports.discard(name)
        if not name.startswith(("app.api.", "app.main", "app.adapters.")):
            assert not any(dep.startswith(("app.api.", "app.adapters.")) for dep in imports), name
        graph[name] = imports
    # CycleError includes the offending import chain in CI output.
    assert len(tuple(TopologicalSorter(graph).static_order())) == len(files)
