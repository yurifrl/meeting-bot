"""One addressed request per process. Never capture the Listener's screen."""

import asyncio
import json
import os
import sys

from freefall.act.executor import Executor
from freefall.brain import Brain, BrainConfig
from freefall.capture import FrameRing, encode_jpeg
from freefall.clock import SessionClock
from freefall.providers import get_provider
from freefall.safety.gate import SafetyGate
from freefall.types import Frame
from PIL import Image


class TextOnly:
    """Freefall plans against a blank page. Only text may leave the pod."""

    def __init__(self, provider):
        self.provider = provider
        self.name = provider.name

    def stream(self, messages, *, images, max_tokens):
        return self.provider.stream(messages, images=(), max_tokens=max_tokens)


async def compose(request, provider):
    if not isinstance(request, str) or not 0 < len(request.strip()) <= 1000:
        raise ValueError("Invalid request")
    clock = SessionClock()
    ring = FrameRing(1)
    page = Image.new("RGB", (320, 180), "white")
    ring.push(Frame(encode_jpeg(page), *page.size, clock.now(), label="Blank meeting document"))
    brain = Brain(
        provider=TextOnly(provider),
        decider=None,
        ring=ring,
        executor=Executor(None, clock, live=False),
        gate=SafetyGate(platform="linux"),
        clock=clock,
        config=BrainConfig(
            guide=True, draw=False, platform="linux", dry_run=False,
            max_turns=1, max_tokens=900, max_seconds=40, verify_done=False,
        ),
        printer=lambda _: None,
    )
    try:
        brain.hints.append(
            'Folio writes your answer into a new plain text document on the meeting desktop. '
            'Respond using only say "text" commands, one per line of the document. '
            'Write the requested content directly in the requested language. '
            'No screenshot or meeting history is provided. Never claim to have acted in other apps.'
        )
        result = await asyncio.wait_for(brain.run(request), timeout=45)
        text = "\n".join(brain.said).strip()
        if result.status != "done" or not text or "\0" in text or len(text.encode()) > 12000:
            raise RuntimeError("Freefall returned no usable document")
        return text
    finally:
        brain.tasks.close()


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        provider = get_provider(os.environ["FREEFALL_PROVIDER"])
        print(json.dumps(asyncio.run(compose(request, provider)), ensure_ascii=False))
    except Exception:
        # No provider error body, user data or credentials in container logs.
        sys.exit(1)
