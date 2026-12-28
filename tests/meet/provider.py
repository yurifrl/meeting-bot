"""Offline OpenRouter adapter installed only in the disposable Kind image."""

import json
import time

from freefall.providers.fake import FakeProvider


def record(event):
    # Keep timings and control names only, never prompts, keys or screen data.
    with open("/tmp/folio-provider.jsonl", "a") as output:
        print(json.dumps({"event": event, "at": time.time_ns() // 1_000_000}), file=output)


class Scripted(FakeProvider):
    def __init__(self):
        super().__init__(script=[
            'press ctrl+end\npress return\ntype "Handoff complete"\npress ctrl+s\n',
            'done "Saved"\n',
        ], chunk=5)

    async def stream(self, messages, **kwargs):
        try:
            payload = json.loads(messages[-1].content)
            (question,) = payload["questions"]
        except (ValueError, KeyError, TypeError):
            # Only a real desktop planner turn carries both the original
            # request and a frame. Risk and completion checks are separate.
            if not kwargs.get("images") or not any("Handoff complete" in m.content for m in messages):
                raise ValueError("Missing original task or screenshot")
            if not self.calls:
                record("plan")
            async for chunk in super().stream(messages, **kwargs):
                yield chunk
            return

        name = question["name"]
        answer = {"name": name, "type": question["type"]}
        if name == "meet_action":
            choice = {
                "Share your screen and add Handoff complete to the open document, then save it.": "share_and_task",
                "Stop presenting.": "stop_sharing",
                "Leave this call.": "leave",
            }.get(payload["text"])
            expected = {"sharing": choice == "stop_sharing", "starting": False, "pending": False}
            if not choice or kwargs.get("images") or payload["state"] != expected:
                record("unexpected")
                raise ValueError("Unexpected intake event")
            record(choice)
            answer["choice"] = choice
        elif name == "vision_ready":
            (frame,) = kwargs["images"]
            if (frame.width, frame.height) != (64, 64) or not frame.jpeg.startswith(b"\xff\xd8"):
                raise ValueError("Expected the synthetic vision check")
            record(name)
            answer["choice"] = "blue"
        elif name == "risk":
            answer["score"] = 0
        elif name == "step_done" and kwargs.get("images"):
            record("verify")
            answer["probability"] = 0.99
        else:
            raise ValueError("Unexpected decision")
        yield json.dumps({"answers": [answer]})


def create(model, config):
    if model != "folio-ci" or config.api_key("openrouter") != "fixture-only":
        raise ValueError("Disposable fixture required")
    return Scripted()
