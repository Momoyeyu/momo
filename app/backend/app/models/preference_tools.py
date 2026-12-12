"""Shared argument schema and error contract for settings tools."""

from pydantic import BaseModel, ConfigDict


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def tool_schema(model):
    """Drop documentation annotations from the model-visible schema."""

    def compact(value):
        if isinstance(value, list):
            return [compact(item) for item in value]
        if not isinstance(value, dict):
            return value
        return {
            key: {name: compact(schema) for name, schema in item.items()}
            if key in {"properties", "$defs"}
            else compact(item)
            for key, item in value.items()
            if key not in {"title", "default"}
        }

    return compact(model.model_json_schema())


class PreferencesError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
