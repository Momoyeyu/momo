"""The inference adapter composes projection, presentation and archive repair."""
import ast
from pathlib import Path

import pytest


@pytest.mark.parametrize("module", ["prompt_projection", "reply_presentation", "compress"])
def test_projection_presentation_and_maintenance_do_not_import_the_turn_runner(module):
    services = Path(__file__).resolve().parents[1] / "app/services"
    tree = ast.parse((services / f"{module}.py").read_text())
    for statement in ast.walk(tree):
        if isinstance(statement, ast.ImportFrom):
            if statement.module in {"turn", "app.services.turn"}:
                pytest.fail(f"{module}:{statement.lineno} imports the turn runner")
            if (statement.module in {None, "app.services"} and
                    any(alias.name == "turn" for alias in statement.names)):
                pytest.fail(f"{module}:{statement.lineno} imports the turn runner")
        elif isinstance(statement, ast.Import):
            assert all(alias.name != "app.services.turn" for alias in statement.names)
