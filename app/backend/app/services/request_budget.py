"""Budget the active Pi request before any pixels or private tools leave the host."""

from __future__ import annotations

import copy
from functools import partial

from ..core import llm
from . import compress, computer_tools, intro, vision
from .context_policy import Budget, Policy, PrefixUpperBound, estimate, estimate_request
from .prefix_budget import measured_prefixes
from .prompt_projection import ContextMessages

CONTEXT_CAPACITY_ERRORS = {
    "Context capacity reached; please retry after maintenance",
    "Current turn exceeds the configured context budget",
}


def fit_pending_observation(messages, cfg, tools, *, game_event, cancelled):
    try:
        computer_tools.fit_observation(messages, cfg, tools)
    except vision.VisionError as error:
        refresh = getattr(messages, "refresh_observation", None)
        if str(error) != "computer.budget" or not game_event or refresh is None:
            raise
        # A slow maintenance run can outlive the authorization of the old frame.
        computer_tools.discard_observation()
        placeholder = computer_tools._observation_message("momo-observation:pending", 512, 512)
        compress.guard_request(cfg, messages, tools, cancelled=cancelled, extra_messages=[placeholder])
        if cancelled():
            raise llm.LlmError("Context preparation cancelled")
        refresh()
        computer_tools.fit_observation(messages, cfg, tools)
    return computer_tools.observation_budget()


class RequestBudget:
    """Own model limits and the measured prefix for one turn, including all tool steps."""

    def __init__(self, cfg, messages, audience, prefix_scope, cancelled):
        self.cfg = cfg
        self.messages = messages
        self.audience = audience
        self.scope = prefix_scope
        self.cancelled = cancelled
        self.limits = Budget.from_config(cfg)
        self.measured = None
        self.transient_clock = False

    def _fit_images(self, tools, extras):
        fit = partial(vision.fit_history, self.messages, self.cfg, tools, extra_messages=extras)
        if isinstance(self.messages, ContextMessages):
            self.messages.fit_images = fit
        fit()

    def prepare(self, tools, *, can_recover, compact_catalog, game_event, clock):
        """Return bytes to compact and whether a pending observation must be consumed."""
        messages = self.messages
        if self.scope:
            measured_prefixes.restore(messages, self.cfg, tools, self.scope)
        reservation = computer_tools.observation_budget()
        extras = [*reservation, *clock]
        if (compact_catalog and isinstance(messages, ContextMessages)
                and not messages.compact_performance and not intro.restricted()
                and estimate_request(messages, tools, extra_messages=extras) > self.limits.safe):
            messages.compact_performance = True
            messages.refresh()
        self._fit_images(tools, extras)
        can_recover = can_recover and self.limits.output < self.limits.window
        if reservation:
            if can_recover:
                try:
                    computer_tools.fit_observation(messages, self.cfg, tools)
                    reservation = computer_tools.observation_budget()
                except vision.VisionError as error:
                    if str(error) != "computer.budget":
                        raise
            else:
                reservation = fit_pending_observation(
                    messages, self.cfg, tools, game_event=game_event, cancelled=self.cancelled,
                )
                if not reservation:
                    raise vision.VisionError("computer.observationExpired")
            extras[:] = [*reservation, *clock]
        if can_recover or reservation:
            excess = estimate_request(messages, tools, extra_messages=extras) - self.limits.safe
            if excess > 0:
                if can_recover:
                    return excess, False
                raise vision.VisionError("computer.budget")
        compress.guard_request(self.cfg, messages, tools, cancelled=self.cancelled, extra_messages=extras)
        return 0, bool(reservation)

    def capture_edge(self, call, tools):
        """Reserve the largest supported capture before invoking an observation tool."""
        for edge in (1536, 1024, 512):
            reservation = computer_tools.capture_budget(call, edge)
            if not reservation:
                return edge
            self._fit_images(tools, reservation)
            try:
                compress.guard_request(self.cfg, self.messages, tools, cancelled=self.cancelled, extra_messages=reservation)
                return edge
            except llm.LlmError as error:
                if str(error) not in CONTEXT_CAPACITY_ERRORS:
                    raise
        return None

    def record_usage(self, tools, usage):
        tokens = usage.get("input", 0) + usage.get("cacheRead", 0) + usage.get("cacheWrite", 0)
        if self.measured is not None and tokens > 0:
            if isinstance(self.messages, ContextMessages):
                prior = self.measured, copy.deepcopy(tools), tokens
                self.messages.usage_anchor = PrefixUpperBound(*prior) if self.transient_clock else prior
            if self.scope:
                measured_prefixes.remember(self.measured, self.cfg, tools, self.scope, tokens)
        Policy(self.cfg, self.audience, tools).record_usage({
            "prompt_tokens": tokens, "completion_tokens": usage.get("output", 0),
            "prompt_cache_hit_tokens": usage.get("cacheRead", 0),
        })

    def record_request(self, tools):
        Policy(self.cfg, self.audience, tools).record_request(estimate(self.messages, tools))
