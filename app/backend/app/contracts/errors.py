"""Failures shared across model calls, local executors and API error mapping."""

import re


class LlmError(Exception):
    """LLM 调用失败；str(e) 直接作为 SSE error 事件的 message。"""


def _minecraft_validation(value):
    if not isinstance(value, dict) or not {'path','rule'} <= value.keys() or set(value)-{'path','rule','minimum','maximum','choices'}:
        return None
    path, rule = value.get('path'), value.get('rule')
    if not isinstance(path,str) or len(path)>160 or not re.fullmatch(r'(?:args|skill)(?:\.[A-Za-z][A-Za-z0-9_]{0,40}|\[\d{1,3}\])*',path):
        return None
    if not isinstance(rule,str) or rule not in {'object','unknown_field','required','array','integer','string','enum','schema','conditional_fields','supported_skill','duplicate_cell','build_extent','bytes'}:
        return None
    for key in ('minimum','maximum'):
        if key in value and (type(value[key]) is not int or not -2147483647 <= value[key] <= 2147483647):
            return None
    if 'minimum' in value and 'maximum' in value and value['minimum']>value['maximum']:
        return None
    if 'choices' in value and (not isinstance(value['choices'],list) or not 1<=len(value['choices'])<=32 or any(not isinstance(x,str) or len(x)>80 or any(ord(c)<32 or ord(c)>126 for c in x) for x in value['choices'])):
        return None
    return dict(value)


class HostError(RuntimeError):
    def __init__(self, message, *, validation=None):
        super().__init__(message)
        self.validation = _minecraft_validation(validation) if message=='MINECRAFT_INPUT' else None
