"""Runtime dependency directions, including imports inside functions and handlers."""

from __future__ import annotations

import ast
from importlib.util import resolve_name
from pathlib import Path

import pytest

APP = Path(__file__).resolve().parent.parent / "app"

# Shared wire and error contracts cannot depend on any implementation.
# HTTP handlers use application services. Only startup composes every layer.
ALLOWED = {
    "contracts": set(),
    "core": {"contracts"},
    "models": {"contracts", "core"},
    "services": {"contracts", "core", "models"},
    "api": {"contracts", "models", "services"},
    "adapters": {"contracts", "core", "services"},
    "entry": {"contracts", "core", "models", "services", "api", "adapters"},
}


def _layer(module: str) -> str:
    parts = module.split(".")
    if len(parts) == 1 or parts[1] in {"main", "__init__"}:
        return "entry"
    return parts[1]


def _typing_guard(node):
    return (
        isinstance(node, ast.Name) and node.id == "TYPE_CHECKING"
        or isinstance(node, ast.Attribute) and node.attr == "TYPE_CHECKING"
        and isinstance(node.value, ast.Name) and node.value.id in {"typing", "typing_extensions"}
    )


def _runtime_dependencies(tree, package):
    stack = list(tree.body)
    while stack:
        node = stack.pop()
        if isinstance(node, ast.If) and _typing_guard(node.test):
            # The else branch really does run, even inside a lazy function.
            stack.extend(node.orelse)
            continue
        if isinstance(node, ast.Import):
            for name in node.names:
                yield node.lineno, name.name
        elif isinstance(node, ast.ImportFrom):
            target = resolve_name("." * node.level + (node.module or ""), package)
            if target == "app":
                for name in node.names:
                    yield node.lineno, f"app.{name.name}"
            else:
                yield node.lineno, target
        elif isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant):
            name = node.args[0].value
            if isinstance(name, str) and ast.unparse(node.func) in {"__import__", "import_module", "importlib.import_module"}:
                base = package
                if len(node.args) > 1 and isinstance(node.args[1], ast.Constant) and isinstance(node.args[1].value, str):
                    base = node.args[1].value
                yield node.lineno, resolve_name(name, base)
        stack.extend(ast.iter_child_nodes(node))


def _violations(path: Path, source: str):
    relative = path.relative_to(APP)
    layer = _layer("app." + ".".join(relative.with_suffix("").parts))
    assert layer in ALLOWED, f"Unclassified layer: {relative}"
    package = ".".join(("app", *relative.parent.parts))
    for line, target in _runtime_dependencies(ast.parse(source, filename=str(path)), package):
        if target != "app" and not target.startswith("app."):
            continue
        dependency = _layer(target)
        if dependency != layer and dependency not in ALLOWED[layer]:
            yield f"{relative}:{line}  {layer} → {target}"


def test_layers_only_depend_downwards():
    violations = [
        violation
        for path in sorted(APP.rglob("*.py"))
        for violation in _violations(path, path.read_text(encoding="utf-8"))
    ]
    assert not violations, "Invalid runtime dependency:\n  " + "\n  ".join(violations)


@pytest.mark.parametrize("statement", [
    "from ...services.context_policy import Budget",
    "from ...services import pi_transport",
    "from ... import services as helpers",
    "from app.services.pi_transport import complete",
    "from app import services",
    "import app.services.pi_transport as pi",
    "import sys, app.services",
    "importlib.import_module('app.services.pi_transport')",
    "__import__('app.services.pi_transport')",
])
def test_nested_runtime_imports_cannot_skip_a_layer(statement):
    path = APP / "core" / "nested" / "client.py"
    assert len(list(_violations(path, f"def lazy():\n    {statement}"))) == 1


def test_type_annotations_do_not_hide_runtime_fallbacks():
    path = APP / "core" / "client.py"
    source = """if typing.TYPE_CHECKING:
    from ..models import ChatMessage
else:
    from ..services.llm import chat_completion
"""
    assert list(_violations(path, source)) == [f"{path.relative_to(APP)}:4  core → app.services.llm"]


def test_contracts_are_leaves_and_handlers_cannot_reach_storage():
    assert list(_violations(APP / "contracts" / "errors.py", "import app.core.db"))
    assert list(_violations(APP / "api" / "preferences.py", "from ..core.state import load"))
    assert not list(_violations(APP / "api" / "preferences.py", "from ..contracts.errors import HostError"))
