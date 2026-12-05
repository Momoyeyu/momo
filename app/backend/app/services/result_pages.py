"""Keep large tool results readable within the lifetime of one active turn."""
import json
from secrets import token_urlsafe

from .context_policy import Budget, estimate_request


NAME = 'harness_result_read'
DECLARATION = {
    'type': 'function',
    'function': {
        'name': NAME,
        'description': 'Read a retained tool result by entryId without repeating its action. Use nextOffset to continue.',
        'parameters': {
            'type': 'object',
            'additionalProperties': False,
            'required': ['entryId'],
            'properties': {
                'entryId': {'type': 'string'},
                'offset': {'type': 'integer', 'minimum': 0},
                'limit': {'type': 'integer', 'minimum': 1, 'maximum': 4000},
            },
        },
    },
}


def _json(data):
    return json.dumps(data, ensure_ascii=False, separators=(',', ':'))


class ResultPages:
    def __init__(self):
        self.results = {}
        self.pages = {}
        self.live_observations = set()

    def _page(self, entry, offset, limit):
        value = self.results[entry]
        data = {'text': value[offset:offset + limit]}
        if offset + limit < len(value):
            data['nextOffset'] = offset + limit
        return _json(data)

    def read(self, call):
        row = {'role': 'tool', 'tool_call_id': call.get('id', ''), 'content': ''}
        try:
            args = json.loads(call['function']['arguments'])
            entry = args['entryId']
            offset, limit = args.get('offset', 0), args.get('limit', 2000)
            if (entry not in self.results or type(offset) is not int or offset < 0
                    or type(limit) is not int or not 1 <= limit <= 4000):
                raise ValueError
        except (KeyError, TypeError, ValueError):
            row['content'] = _json({'error': 'Unknown result or invalid page in this run.'})
            return row
        row['content'] = self._page(entry, offset, limit)
        self.pages[id(row)] = (entry, offset)
        return row

    def fit(self, messages, cfg, tools, reservation=()):
        """Preserve call/result pairs. Replace bulk content only under actual pressure."""
        replies = [row for row in messages if row.get('role') == 'tool'
                   and row.get('tool_call_id') not in self.live_observations and isinstance(row.get('content'), str)]
        if not tools or not replies:
            return tools
        safe = Budget.from_config(cfg).safe
        if estimate_request(messages, tools, extra_messages=reservation) <= safe:
            return tools
        # A requested page is the model's current evidence. Retire earlier pages first.
        latest_page = replies[-1] if replies and id(replies[-1]) in self.pages else None
        offered = tools if DECLARATION in tools else [*tools, DECLARATION]
        for row in sorted(replies, key=lambda row: len(row['content'].encode()), reverse=True):
            content = row['content']
            if row is latest_page or len(content.encode()) <= 256:
                continue
            if id(row) in self.pages:
                entry, offset = self.pages[id(row)]
            else:
                entry, offset = token_urlsafe(16), 0
                self.results[entry] = content
            pointer = {'entryId': entry, 'length': len(self.results[entry])}
            if offset:
                pointer['offset'] = offset
            row['content'] = _json(pointer)
            if estimate_request(messages, offered, extra_messages=reservation) <= safe:
                return offered
        if latest_page is not None:
            entry, offset = self.pages[id(latest_page)]
            high = len(json.loads(latest_page['content'])['text'])
            low = 1
            # Preserve at least one complete Unicode character. The caller's final
            # guard still rejects a request whose fixed inputs alone cannot fit.
            while low < high:
                size = (low + high + 1) // 2
                latest_page['content'] = self._page(entry, offset, size)
                if estimate_request(messages, offered, extra_messages=reservation) <= safe:
                    low = size
                else:
                    high = size - 1
            if high:
                latest_page['content'] = self._page(entry, offset, low)
        return offered if self.results else tools
