"""Offline OpenRouter adapter installed only in the disposable Kind image."""

import json
import time

from freefall.providers.fake import FakeProvider

VOICE_TASKS = {
    "please write blue ocean and save": ("voice_plan", "Blue Ocean"),
    "please write green mountain and save": ("followup_plan", "Green Mountain"),
}


def record(event):
    # Keep timings and control names only, never prompts, keys or screen data.
    with open("/tmp/folio-provider.jsonl", "a") as output:
        print(json.dumps({"event": event, "at": time.time_ns() // 1_000_000}), file=output)


class Scripted(FakeProvider):
    def __init__(self):
        super().__init__(script=['done "Saved"\n'], chunk=5)

    async def stream(self, messages, **kwargs):
        try:
            payload = json.loads(messages[-1].content)
            question, *other = payload["questions"]
        except (ValueError, KeyError, TypeError):
            # Only a real desktop planner turn carries both the original
            # request and a frame. Risk and completion checks are separate.
            text = " ".join(m.content for m in messages)
            plans = [plan for task, plan in VOICE_TASKS.items() if task in text.casefold()]
            if "Handoff complete" in text:
                plans.append(("plan", "Handoff complete"))
            if not kwargs.get("images") or len(plans) != 1:
                raise ValueError("Missing original task or screenshot")
            if not self.calls:
                event, line = plans[0]
                record(event)
                self.scripts.insert(0, f'press ctrl+end\npress return\ntype "{line}"\npress ctrl+s\n')
            async for chunk in super().stream(messages, **kwargs):
                yield chunk
            return

        name = question["name"]
        answer = {"name": name, "type": question["type"]}
        answers = [answer]
        if name == "meet_action":
            (work,) = other
            if work["name"] != "computer_work" or work["type"] != "predicate":
                raise ValueError("Expected independent computer work question")
            choice = {
                "Share your screen and add Handoff complete to the open document, then save it.": "share_and_task",
                "Stop presenting.": "stop_sharing",
                "Leave this call.": "leave",
            }.get(payload["text"])
            if payload["text"].casefold().rstrip(".!?") in VOICE_TASKS:
                choice = "desktop_task"
            expected = {"sharing": choice in ("desktop_task", "stop_sharing"), "starting": False, "pending": False}
            if not choice or kwargs.get("images") or payload["state"] != expected:
                record("unexpected")
                raise ValueError("Unexpected intake event")
            record(choice)
            answer["choice"] = {"share_and_task": "share_screen", "desktop_task": "none"}.get(choice, choice)
            answers.append({
                "name": work["name"], "type": work["type"],
                "probability": 1 if choice in ("share_and_task", "desktop_task") else 0,
            })
        elif other:
            raise ValueError("Unexpected additional question")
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
        yield json.dumps({"answers": answers})


def create(model, config):
    if model != "folio-ci" or config.api_key("openrouter") != "fixture-only":
        raise ValueError("Disposable fixture required")
    return Scripted()
