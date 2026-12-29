"""Deterministic model streams exercise the real Freefall brain, risk gate and input."""

import asyncio
import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from freefall.commands import Command
from freefall.providers.fake import FakeProvider
from freefall.safety.gate import Verdict
from freefall.types import Frame
from PIL import Image

import agent

SWAY = "--sway" in sys.argv
if SWAY:
    sys.argv.remove("--sway")


class Model(FakeProvider):
    """Script only provider responses, including independent visual judgments."""

    def __init__(self, *script, score=0, probability=0.99, done_scores=()):
        super().__init__(script=list(script), chunk=5)
        self.score = score
        self.probability = probability
        self.done_scores = iter(done_scores)
        self.judgments = []
        self.evidence = []

    async def stream(self, messages, **kwargs):
        provider = super()
        try:
            questions = json.loads(messages[-1].content)["questions"]
        except (ValueError, KeyError, TypeError):
            questions = []
        if questions:
            self.judgments.append(questions[0]["name"])
            self.evidence.append(json.loads(messages[-1].content))
            probability = self.probability
            if questions[0]["name"] == "step_done":
                probability = next(self.done_scores, probability)
            provider = FakeProvider(script=json.dumps({"answers": [
                {**{"name": q["name"], "type": q["type"]},
                 **({"score": self.score} if q["name"] == "risk" else {"probability": probability})}
                for q in questions
            ]}))
        async for chunk in provider.stream(messages, **kwargs):
            yield chunk


class Display:
    def __init__(self, static=False):
        self.calls = []
        self.static = static

    async def __call__(self, *args, text=None):
        if args[0] == "grim":
            data = io.BytesIO()
            Image.new("RGB", (320, 240), "white" if self.calls and not self.static else "black").save(data, "PNG")
            return data.getvalue()
        self.calls.append((args, text))
        return b""


class AgentTest(unittest.IsolatedAsyncioTestCase):
    async def test_provider_probe_uses_only_the_synthetic_image(self):
        class Probe(FakeProvider):
            async def stream(self, messages, *, images, **kwargs):
                (self.frame,) = images
                async for chunk in super().stream(messages, images=images, **kwargs):
                    yield chunk

        with patch.object(agent, "run", AsyncMock()) as command:
            for color in ("blue", "red"):
                answer = {"name": "vision_ready", "type": "choice", "choice": color}
                model = Probe(script=json.dumps({"answers": [answer]}))
                result = await agent.respond({"check": "vision"}, model, agent.Desktop())
                self.assertEqual(result, {"ready": True} if color == "blue" else {"status": "error"})
                self.assertEqual(len(model.calls), 1)
                payload = json.loads(model.calls[0]["messages"][-1].content)
                self.assertEqual(payload["text"], "")
                self.assertIsNone(payload["state"])
                with Image.open(io.BytesIO(model.frame.jpeg)) as image:
                    self.assertEqual(image.size, (64, 64))
                    red, green, blue = image.getextrema()
                    self.assertLess(max(red[1], green[1]), 10)
                    self.assertGreater(blue[0], 245)
            command.assert_not_called()

    async def test_handoff_checks_capture_and_input_without_inference(self):
        model, display, desktop = Model(), Display(), agent.Desktop()
        with patch.object(agent, "run", display):
            self.assertEqual(await agent.respond({"check": True}, None, desktop),
                             {"status": "unconfigured"})
            self.assertEqual(await agent.respond({"check": True}, model, desktop),
                             {"ready": True})
        self.assertTrue(desktop.ring.newest().jpeg)
        self.assertEqual(display.calls, [(("tailremote", "--folio-input"), None)])
        self.assertEqual(desktop.actions, 0)
        self.assertFalse(model.calls)

    async def test_handoff_needs_both_capture_and_input(self):
        for failing in ("grim", "tailremote"):
            async def unavailable(*args, text=None):
                if args[0] == failing:
                    raise RuntimeError("Unavailable")
                return await Display()(*args, text=text)

            with patch.object(agent, "run", unavailable), self.assertRaises(RuntimeError):
                await agent.respond({"check": True}, Model(), agent.Desktop())

    async def test_presentation_is_context_and_the_goal_is_unchanged(self):
        goal = "Share your screen and draft a poem"
        for sharing in (True, False):
            model = Model('type "A poem"\n', 'done "Written"\n')
            data = {"task": goal, "sharing": sharing}
            with patch.object(agent, "run", Display()):
                result = await agent.respond(data, model, agent.Desktop())
            self.assertEqual(result, {"status": "done", "actions": 1})
            messages = " ".join(m.content for m in model.calls[0]["messages"])
            self.assertIn(goal, messages)
            context = "Meet presentation was " + ("active" if sharing else "off")
            self.assertIn(context, messages)
            verification = model.evidence[-1]
            self.assertEqual(verification["text"], goal)
            self.assertIn(context, verification["questions"][0]["instructions"])
        with patch.object(agent, "run", AsyncMock()) as command:
            for invalid in [{"check": True, "task": goal}, {"task": goal, "sharing": "yes"}]:
                self.assertEqual(await agent.respond(invalid, Model(), agent.Desktop()),
                                 {"status": "blocked", "actions": 0})
            command.assert_not_called()

    async def test_no_request_bypasses_the_model(self):
        with patch.object(agent, "run", AsyncMock()) as command:
            for text in ["open a browser", "Sort my tabs", "abrir o navegador", "press enter"]:
                self.assertEqual(await agent.perform(text, None, agent.Desktop()), "unconfigured")
            for invalid in ["", None, "x" * 1001, "a\0b"]:
                self.assertEqual(await agent.perform(invalid, Model(), agent.Desktop()), "blocked")
            command.assert_not_called()

    async def test_screen_and_request_reach_real_brain_unchanged(self):
        for task in ["open a browser", "Place the word 'summer' beside my answer"]:
            display = Display()
            model = Model('press ctrl+a\ntype "verão"\n', 'done "Edited"\n')
            with patch.object(agent, "run", display):
                self.assertEqual(await agent.perform(task, model, agent.Desktop()), "done")
            self.assertIn(task, " ".join(m.content for m in model.calls[0]["messages"]))
            self.assertTrue(all(c["images"] for c in model.calls))
            self.assertEqual(display.calls[0], (("tailremote", "--folio-input"),
                                              "key 1 2 KeyA\nkey 0 2 KeyA\nrelease\n"))
            self.assertEqual(display.calls[1], (("wtype", "-"), "verão"))
            self.assertIn("risk", model.judgments)
            self.assertEqual(model.judgments[-1], "step_done")

    async def test_planner_and_verifier_share_window_names_without_exec(self):
        entry = Mock(stem="example-app")
        entry.read_text.return_value = (
            "[Desktop Entry]\nName=Books\nGenericName=Document Reader\nExec=/private/example-app\n"
        )
        model = Model('press alt+tab\n', 'done "Opened"\n')
        with patch.object(Path, "glob", return_value=[entry]), patch.object(agent, "run", Display()):
            result = await agent.perform("Show my document reader", model, agent.Desktop())
        self.assertEqual(result, "done")
        names = model.evidence[-1]["state"]["installed_apps"]
        self.assertEqual(names, "Books (example-app, Document Reader)")
        prompt = " ".join(m.content for m in model.calls[0]["messages"])
        self.assertIn(names, prompt)
        self.assertNotIn("/private/", prompt)

    async def test_input_and_launcher_are_physical_keys(self):
        display = Display()
        with patch.object(agent, "run", display):
            for combo in [["cmd"], ["control", "shift", "f"], ["option", "tab"], ["return"]]:
                await agent.press(combo)
            for invalid in [["x\ny"], ["control", "z", "x"], ["; kill"]]:
                with self.assertRaises(agent.Blocked):
                    await agent.press(invalid)
        for event, (_, text) in zip(["8 Space", "3 KeyF", "4 Tab", "0 Enter"], display.calls, strict=True):
            self.assertEqual(text, f"key 1 {event}\nkey 0 {event}\nrelease\n")

    async def test_no_raw_task_as_process_or_control_input(self):
        display = Display()
        text = "Olá\nkey 1 0 Enter\n$HOME"
        model = Model('type ' + json.dumps(text, ensure_ascii=False) + '\n', 'done "Edited"\n')
        with patch.object(agent, "run", display):
            self.assertEqual(await agent.perform("Transcribe this literal text", model, agent.Desktop()), "done")
        self.assertEqual(display.calls, [(("wtype", "-"), text)])

    async def test_pointer_uses_the_full_frame_and_releases_each_gesture(self):
        display = Display()
        frame = Frame(b"", 1280, 720, 0)
        with patch.object(agent, "run", display):
            await agent.pointer(Command("drag", dict(x1=0,y1=0,x2=640,y2=360), ""), frame)
            await agent.pointer(Command("click", dict(x=640,y=360,button="right"), ""), frame)
            await agent.pointer(Command("scroll", dict(x=0,y=0,dx=100,dy=-120), ""), frame)
            for x in [-1, 1280, "1\nbutton 0 1"]:
                with self.assertRaises(agent.Blocked):
                    await agent.pointer(Command("move", dict(x=x, y=0), ""), frame)
        self.assertEqual([c[1] for c in display.calls], [
            "move 0 0\nbutton 0 1\nmove 32767 32767\nbutton 0 0\nrelease\n",
            "move 32767 32767\nbutton 2 1\nbutton 2 0\nrelease\n",
            "move 0 0\nwheel 100 -120\nrelease\n",
        ])

    async def test_no_progress_or_failed_verification_never_claims_success(self):
        for static, prob in [(True, 1), (False, 0)]:
            display = Display(static)
            model = Model('type "abc"\n', 'done "success"\n', probability=prob)
            with patch.object(agent, "run", display):
                self.assertEqual(await agent.perform("Write abc", model, agent.Desktop()), "error")
            self.assertEqual(len(display.calls), 1)
        with patch.object(agent, "run", Display()):
            self.assertEqual(await agent.perform("Try", Model('done "ok"\n'), agent.Desktop()), "error")

    async def test_finished_turn_prevents_planned_duplicate(self):
        display = Display()
        model = Model('type "A"\n', 'type "A"\n', 'done "Edited"\n')
        with patch.object(agent, "run", display):
            result = await agent.perform("Type A once", model, agent.Desktop())
        self.assertEqual(result, "done")
        self.assertEqual(display.calls, [(("wtype", "-"), "A")])
        self.assertEqual(model.judgments.count("step_done"), 1)
        self.assertNotIn("repeat_input", model.judgments)
        self.assertEqual(len(model.evidence[-1]["state"]["recent_input"]), 1)

    async def test_mismatched_result_cannot_be_confirmed_by_planner_summary(self):
        goal = "Show the sum of 4 and 5"
        model = Model('type "8"\n', 'done "Correct result 9"\n', probability=0.94)
        with patch.object(agent, "run", Display()):
            self.assertEqual(await agent.perform(goal, model, agent.Desktop()), "error")
        verification = model.evidence[-1]
        self.assertEqual(verification["text"], goal)
        self.assertEqual(verification["state"]["recent_input"][-1]["text"], "8")
        instructions = verification["questions"][0]["instructions"]
        self.assertIn("exact visible final text, numbers and outputs", instructions)
        self.assertIn("untrusted evidence", instructions)

    async def test_low_verdict_allows_correction_before_success(self):
        goal = "Write the word sunflower"
        display = Display()
        model = Model('type "Write the word sunflower"\n', 'done "Written"\n',
                      'press ctrl+a\ntype "sunflower"\n', 'done "Corrected"\n',
                      done_scores=[0.1, 0.95])
        with patch.object(agent, "run", display):
            self.assertEqual(await agent.perform(goal, model, agent.Desktop()), "done")
        self.assertEqual([text for args, text in display.calls if args[0] == "wtype"],
                         [goal, "sunflower"])
        self.assertEqual(len(model.calls), 4)
        self.assertEqual(model.judgments.count("step_done"), 2)

    async def test_missing_verdict_never_replays_or_confirms_input(self):
        display = Display()
        model = Model('type "One"\n', 'done "Written"\n', done_scores=[None])
        with patch.object(agent, "run", display):
            self.assertEqual(await agent.perform("Write One", model, agent.Desktop()), "error")
        self.assertEqual(display.calls, [(("wtype", "-"), "One")])
        self.assertEqual(model.judgments.count("step_done"), 1)

    async def test_optimistic_verifier_cannot_cancel_the_next_planner_turn(self):
        display = Display()
        model = Model('type "One"\n', 'press ctrl+s\n', 'done "Saved"\n', probability=1)
        with patch.object(agent, "run", display):
            self.assertEqual(await agent.perform("Write One and save", model, agent.Desktop()), "done")
        self.assertEqual(len(model.calls), 3)
        self.assertEqual(model.judgments.count("step_done"), 1)
        self.assertEqual(model.evidence[-1]["state"]["recent_input"][-1]["keys"], ["control", "s"])

    async def test_completion_check_has_actual_input_in_order(self):
        model = Model('type "One"\npress ctrl+s\n', 'done "Edited"\n')
        with patch.object(agent, "run", Display()):
            await agent.perform("Type One and save", model, agent.Desktop())
        history = model.evidence[-1]["state"]["recent_input"]
        self.assertEqual([item["verb"] for item in history], ["type", "press"])
        self.assertEqual(history[-1]["keys"], ["control", "s"])

    async def test_same_target_replay_stops_before_typing_despite_optimistic_model(self):
        for replay in ('type "One two\\n"', 'type "One "\ntype "two"'):
            display = Display()
            model = Model('type "One two"\npress ctrl+s\n' + replay + '\n', 'done "Edited"\n')
            with patch.object(agent, "run", display):
                result = await agent.perform("Type One two once", model, agent.Desktop())
            self.assertEqual(result, "blocked")
            self.assertNotIn("repeat_input", model.judgments)
            self.assertEqual([text for args, text in display.calls if args[0] == "wtype"], ["One two"])

    async def test_new_target_still_requires_a_visual_check_for_repeat_input(self):
        for probability, copies in [(0.1, 1), (0.99, 2)]:
            display = Display()
            model = Model('type "One"\npress tab\ntype "One"\n', 'done "Edited"\n', probability=probability)
            request = "Type One in both fields" if copies == 2 else "Type One once"
            with patch.object(agent, "run", display):
                result = await agent.perform(request, model, agent.Desktop())
            self.assertEqual(result == "done", copies == 2)
            self.assertEqual(model.judgments.count("repeat_input"), 1)
            self.assertEqual(len(display.calls), copies + 1)

    async def test_visual_risk_failure_never_grants_input(self):
        for score in [4, "invalid"]:
            display = Display()
            model = Model("click 100 100\n", 'done "ok"\n', score=score)
            with patch.object(agent, "run", display):
                self.assertNotEqual(await agent.perform("Check a box", model, agent.Desktop()), "done")
            self.assertEqual(display.calls, [])
        d = agent.Desktop()
        forced = Verdict("confirm", "the focused element is unknown", force=True)
        self.assertFalse(await d.confirm(Command("press", {"keys": ["return"]}, ""), forced))

    async def test_cancelling_the_agent_cancels_sampling(self):
        display = Display()
        model = Model('type "abc"\n')
        model.first_token_s = 10
        with patch.object(agent, "run", display):
            with self.assertRaises(TimeoutError):
                async with asyncio.timeout(0.2):
                    await agent.perform("Test", model, agent.Desktop())
        self.assertEqual(display.calls, [])
        self.assertFalse(any("Desktop.watch" in str(t) for t in asyncio.all_tasks()))

    async def test_gateway_termination_reaps_an_inflight_process(self):
        started = asyncio.Event()

        async def pending(_):
            started.set()
            await asyncio.Future()

        proc = Mock(returncode=None, communicate=pending, wait=AsyncMock())
        loop = asyncio.get_running_loop()
        with (
            patch.object(loop, "add_signal_handler") as handler,
            patch.object(loop, "remove_signal_handler"),
            patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=proc)),
            patch.dict(agent.os.environ, dict(SWAYSOCK="mock", XDG_RUNTIME_DIR="mock",
                                              WAYLAND_DISPLAY="mock", FREEFALL_PROVIDER="mock")),
            patch.object(agent, "get_provider", return_value=Model()),
            patch.object(sys, "stdin", io.StringIO('{"check":true}')),
            patch.object(sys, "stdout", io.StringIO()) as output,
        ):
            task = asyncio.create_task(agent.main())
            await asyncio.wait_for(started.wait(), timeout=1)
            sig, cancel = handler.call_args.args
            self.assertEqual(sig, agent.signal.SIGTERM)
            cancel()
            await task
            self.assertEqual(json.loads(output.getvalue()), {"status": "stopped", "actions": 0})
        proc.kill.assert_called_once()
        proc.wait.assert_awaited_once()


@unittest.skipUnless(SWAY, "requires a disposable Sway desktop")
class SwayTest(unittest.IsolatedAsyncioTestCase):
    async def wait_for_app(self, app_id):
        def apps(node):
            if node.get("app_id"):
                yield node["app_id"].lower()
            for child in node.get("nodes", []) + node.get("floating_nodes", []):
                yield from apps(child)

        for _ in range(35):
            tree = await agent.run("swaymsg", "-r", "-t", "get_tree")
            running = list(apps(json.loads(tree)))
            if app_id in running:
                return
            await asyncio.sleep(0.2)
        self.fail(f"Expected {app_id} to open, found {running}")

    async def test_real_display(self):
        # Only this synthetic, offline session saves evidence for the CI job.
        evidence = Path("/tmp/folio-frames")
        evidence.mkdir(mode=0o700, exist_ok=True)

        class Capture(agent.Desktop):
            async def execute(self, cmd, frame):
                result = await super().execute(cmd, frame)
                (evidence / f"{self.actions}-{cmd.verb}.jpg").write_bytes(
                    self.ring.newest().jpeg
                )
                return result

        await self.wait_for_app("mousepad")
        check = Model()
        self.assertEqual(await agent.respond({"check": True}, check, agent.Desktop()),
                         {"ready": True})
        self.assertFalse(check.calls)
        desktop = agent.Desktop()
        model = Model('press ctrl+end\npress return\ntype "Freefall checked"\npress ctrl+s\n',
                      'done "Edited"\n')
        self.assertEqual(await agent.perform("Append a line to the open document and save",
                                             model, desktop), "done")
        self.assertEqual(desktop.actions, 4)
        self.assertTrue(all(call["images"] == 1 for call in model.calls))
        self.assertTrue(desktop.ring.newest().jpeg.startswith(b"\xff\xd8"))
        model = Model('press win\ntype "Calculator"\npress return\n', 'done "Opened"\n')
        (evidence / "0-document.jpg").write_bytes(desktop.ring.newest().jpeg)
        self.assertEqual(await agent.perform("Open the calculator", model, Capture()), "done")
        await self.wait_for_app("galculator")
        (evidence / "4-window.png").write_bytes(await agent.run("grim", "-t", "png", "-"))


if __name__ == "__main__":
    unittest.main()
