"""Shared provider failure contract."""


class LlmError(Exception):
    """LLM 调用失败；str(e) 直接作为 SSE error 事件的 message。"""
