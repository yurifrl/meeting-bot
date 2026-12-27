"""Offline tests. --sway also drives the disposable meeting desktop."""

import io
import json
import sys
import unittest
from unittest.mock import patch

from freefall.commands import Command
from freefall.providers.fake import FakeProvider
from freefall.safety.gate import Verdict
from PIL import Image

import agent


SWAY = "--sway" in sys.argv
if SWAY:
    sys.argv.remove("--sway")

VERIFIED = '{"answers":[{"name":"step_done","type":"predicate","probability":0.99}]}'
CTRL_L = (("tailremote", "--folio-input"), "key 1 2 KeyL\nkey 0 2 KeyL\nrelease\n")
CTRL_S = (("tailremote", "--folio-input"), "key 1 2 KeyS\nkey 0 2 KeyS\nrelease\n")
ENTER = (("tailremote", "--folio-input"), "key 1 0 Enter\nkey 0 0 Enter\nrelease\n")


class Screen:
    """Substitute only the Sway/Wayland tools. Use Freefall's actual loop and gate."""

    def __init__(self):
        self.calls = []
        self.save_fails = False
        self.view = {"id": 3, "focused": True, "app_id": "mousepad", "name": "Meeting notes.txt - Mousepad",
                     "rect": {"x": 0, "y": 0, "width": 853, "height": 480}}

    async def __call__(self, *args, text=None):
        if args[0] == "grim":
            data = io.BytesIO()
            Image.new("RGB", (1280, 720), "white" if len(self.calls) % 2 else "black").save(data, "PNG")
            return data.getvalue()
        if args[-1] == "get_tree":
            return json.dumps({"type": "output", "name": "HEADLESS-1",
                               "rect": {"x": 0, "y": 0, "width": 853, "height": 480},
                               "nodes": [self.view]})
        self.calls.append((args, text))
        if args[-1] == "exec /opt/folio/new-note.sh":
            self.view.update(name="~/Folio-abcd1234.txt - Mousepad", focused=False)
        if args[-1] == "[con_id=3] focus":
            self.view.update(focused=True)
        if args[-1] == "exec netsurf-gtk about:blank":
            self.view.update(app_id="netsurf-gtk", name="about:blank - NetSurf",
                             rect={"x": 10, "y": 36, "width": 833, "height": 434},
                             deco_rect={"height": 26})
        if args[0] == "wtype" and self.view["app_id"] == "mousepad":
            self.view["name"] = "*" + self.view["name"].lstrip("*")
        if (args, text) == CTRL_S and not self.save_fails:
            self.view["name"] = self.view["name"].lstrip("*")
        return '[{"success":true}]'


class AgentTest(unittest.IsolatedAsyncioTestCase):
    async def test_browser_shortcut_is_local_and_idempotent(self):
        screen = Screen()
        with patch.object(agent, "run", screen):
            for phrase in ["Open a browser", "open the browser", "open a browser.",
                           "open the browser!", "open a browser?", "abra o navegador"]:
                self.assertEqual(await agent.perform(phrase, None, agent.Desktop()), "done")
            for task in ["open a browser and find recipes", "open https://example.com", "open terminal"]:
                self.assertEqual(await agent.perform(task, None, agent.Desktop()), "unconfigured")
        self.assertEqual(len(screen.calls), 1)

    async def task(self, script, screen=None):
        self.screen = screen or Screen()
        self.model = FakeProvider(script=script, chunk=5)
        with patch.object(agent, "run", self.screen):
            return await agent.perform("Use the desktop", self.model, agent.Desktop())

    async def test_browser_and_pointer(self):
        outcome = await self.task([
            'open "browser"\n',
            'click 640 360\npress ctrl+l\ntype "https://example.org/"\npress return\n',
            'done "Opened"\n',
            VERIFIED,
        ])
        self.assertEqual(outcome, "done")
        self.assertTrue(all(call["images"] == 1 for call in self.model.calls))
        self.assertIn("cursor set 426 240", self.screen.calls[1][0][-1])
        self.assertIn("cursor press button1", self.screen.calls[1][0][-1])
        self.assertEqual(self.screen.calls[2], CTRL_L)
        self.assertIn((("wtype", "-"), "https://example.org/"), self.screen.calls)
        self.assertEqual(self.screen.calls[-1], ENTER)

    async def test_title_click_focuses_without_pointer_input(self):
        outcome = await self.task([
            'open "browser"\n',
            'click 960 40 left\npress ctrl+l\ntype "https://example.org/"\npress return\n',
            'done "Opened"\n',
            VERIFIED,
        ])
        self.assertEqual(outcome, "done")
        self.assertEqual(self.screen.calls[1], (("swaymsg", "-r", "[con_id=3] focus"), None))
        self.assertEqual(self.screen.calls[2], CTRL_L)

    async def test_editor(self):
        outcome = await self.task([
            'open "notes"\n',
            'type "First line"\npress return\ntype "São Paulo"\npress ctrl+s\n',
            'done "Saved"\n',
            VERIFIED,
        ])
        self.assertEqual(outcome, "done")
        self.assertIn((("swaymsg", "-r", "[con_id=3] focus"), None), self.screen.calls)
        self.assertIn((("wtype", "-"), "São Paulo"), self.screen.calls)
        self.assertEqual(self.screen.calls[-1], CTRL_S)

    async def test_precomposed_lines_use_only_return_and_text(self):
        outcome = await self.task([
            'open "notes"\n',
            'type "First\\nSecond\\\\nThird"\npress ctrl+s\n',
            'done "Saved"\n',
            VERIFIED,
        ])
        self.assertEqual(outcome, "done")
        self.assertEqual(self.screen.calls[2:], [
            (("wtype", "-"), "First"), ENTER,
            (("wtype", "-"), "Second"), ENTER,
            (("wtype", "-"), "Third"), CTRL_S,
        ])

    async def test_filename_after_save_never_becomes_document_text(self):
        screen = Screen()
        desktop = agent.Desktop()
        desktop.saved = True
        with patch.object(agent, "run", screen):
            await desktop.execute(Command("type", {"text": "poem.txt"}, ""), None)
        self.assertEqual(screen.calls, [])

    async def test_moving_across_a_title_bar_never_clicks(self):
        result = await self.task([
            'open "browser"\n', 'move 700 30\n', 'done "Opened"\n', VERIFIED,
        ])
        self.assertEqual(result, "done")
        self.assertEqual(self.screen.calls[-1], (("swaymsg", "-r", "seat seat0 cursor set 466 20"), None))

    async def test_invalid_lines_rejected_before_first_keystroke(self):
        desktop = agent.Desktop()
        screen = Screen()
        desktop.note = "Folio-abcd1234.txt"
        screen.view["name"] = "~/Folio-abcd1234.txt - Mousepad"
        with patch.object(agent, "run", screen):
            for text in ["verse\n" * 12 + "end", "verse\n\t", "verse\n\x00", "ã" * 513]:
                with self.assertRaises(agent.Blocked):
                    await desktop.keyboard(Command("type", {"text": text}, ""))
        self.assertEqual(screen.calls, [])

    async def test_dirty_title_after_save_refuses_success(self):
        screen = Screen()
        screen.save_fails = True
        outcome = await self.task([
            'open "notes"\n', 'type "Verse"\npress ctrl+s\n', 'done "Saved"\n', VERIFIED,
        ], screen)
        self.assertEqual(outcome, "blocked")
        self.assertEqual(screen.calls[-1], CTRL_S)

    async def test_unapproved_input_never_reaches_the_seat(self):
        for command in ['open "Terminal"', 'press win+e', 'type "unsafe"', 'press ctrl+alt+t',
                        'open "browser; exit"', 'hold mouse', 'click 50 50']:
            with self.subTest(command=command):
                self.assertNotEqual(await self.task(command + '\ndone "OK"\n'), "done")
                self.assertEqual(self.screen.calls, [])

    async def test_browser_refuses_local_urls_and_unfocused_typing(self):
        for url in ["file:///etc/hosts", "javascript:alert(1)", "http://example.org",
                    "https://localhost/", "https://10.0.0.1/", "https://user@host.com/",
                    "https://a.svc.cluster.local", "https://foo.com\\@localhost"]:
            self.assertFalse(agent.public_url(url))
        for text in ("file:///etc/hosts", "private message"):
            status = await self.task(['open "browser"\n', f'press ctrl+l\ntype "{text}"\n'])
            self.assertEqual(status, "blocked")
            self.assertEqual([call for call in self.screen.calls if call[1] is not None], [CTRL_L])

    async def test_only_resolve_missing_focus_for_the_same_address_bar(self):
        screen = Screen()
        screen.view.update(app_id="netsurf-gtk")
        desktop = agent.Desktop()
        command = Command("type", {"text": "https://example.org/"}, "")
        missing = Verdict("confirm", "the focused element is unknown")
        with patch.object(agent, "run", screen):
            self.assertFalse(await desktop.confirm(command, missing))
            await desktop.keyboard(Command("press", {"keys": ["control", "l"]}, ""))
            self.assertTrue(await desktop.confirm(command, missing))
            self.assertFalse(await desktop.confirm(command, Verdict("confirm", missing.reason, force=True)))
            self.assertFalse(await desktop.confirm(command, Verdict("confirm", "risk", 1.0)))
            self.assertFalse(await desktop.confirm(Command("type", {"text": "file:///etc/hosts"}, ""), missing))
            screen.view.update(id=4)
            self.assertFalse(await desktop.confirm(command, missing))
        self.assertEqual(screen.calls, [CTRL_L])

    async def test_claims_without_actions_are_not_success(self):
        self.assertEqual(await self.task('done "Success"\n'), "error")
        self.assertEqual(self.screen.calls, [])

    async def test_failed_visual_verification_does_not_replay_input(self):
        outcome = await self.task([
            'open "browser"\n', 'done "Success"\n', VERIFIED.replace("0.99", "0.05")
        ])
        self.assertEqual(outcome, "error")
        self.assertEqual(len(self.model.calls), 3)
        self.assertEqual(len(self.screen.calls), 1)


@unittest.skipUnless(SWAY, "requires a disposable Sway desktop")
class SwayTest(unittest.IsolatedAsyncioTestCase):
    async def test_real_display(self):
        desktop = agent.Desktop()
        self.assertEqual(await agent.perform("Open a browser", None, desktop), "done")
        await desktop.observe()
        view = await desktop.focus()
        self.assertEqual(view["app_id"], "netsurf-gtk")
        display, _ = await agent.windows()
        r = view["rect"]
        frame = desktop.ring.newest()
        self.assertTrue(frame.jpeg.startswith(b"\xff\xd8"))
        x = int((r["x"] - display["x"] + r["width"] / 2) * frame.width / display["width"])
        y = int((r["y"] - display["y"] + r["height"] / 2) * frame.height / display["height"])
        # Exercise real pointer motion, a click and keyboard input. Do not
        # submit the address: this test has no network or model credentials.
        desktop = agent.Desktop()
        model = FakeProvider(script=[
            f'click {x} {y}\npress ctrl+l\ntype "https://example.org/"\npress escape\n',
            'open "notes"\n',
            'type "Freefall checked"\npress ctrl+s\n',
            'done "Saved"\n',
            VERIFIED,
        ])
        self.assertEqual(await agent.perform("Click the browser and write a note", model, desktop), "done")
        self.assertGreaterEqual(desktop.actions, 7)
        saved = await desktop.focus()
        self.assertTrue(desktop.owned_note(saved))
        self.assertFalse(saved["name"].lstrip().startswith("*"), "Mousepad reports unsaved changes")
        self.assertTrue(all(call["images"] == 1 for call in model.calls))
        self.assertGreater(len(desktop.ring.newest().jpeg), 1000)


if __name__ == "__main__":
    unittest.main()
