"""Offline tests of the desktop's single-event script and real Freefall parser."""

import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest.mock import Mock, patch

from freefall.providers.fake import FakeProvider

import intake


def decision(choice, **extra):
    return json.dumps({"answers": [
        {"name": "meet_action", "type": "choice", "choice": choice, **extra}
    ]})


class IntakeTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.provider = Mock(return_value=FakeProvider(script=decision("desktop_task"), chunk=3))

    async def run_script(self, raw):
        stdin = SimpleNamespace(buffer=io.BytesIO(raw))
        output, errors = io.StringIO(), io.StringIO()
        with patch.object(intake, "provider", self.provider), patch("sys.stdin", stdin), \
                redirect_stdout(output), redirect_stderr(errors):
            await intake.main()
        self.assertEqual(errors.getvalue(), "")
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        return json.loads(output.getvalue())

    async def event(self, text, source="chat"):
        return await self.run_script(json.dumps({"source": source, "text": text}).encode())

    async def test_ordinary_content_never_reaches_a_provider(self):
        for source, text in [
            ("chat", "we mentioned @Folio elsewhere"),
            ("chat", "Hey Folio, say hello"),
            ("chat", "@FolioBot do something"),
            ("chat", "@Folio   "),
            ("speech", "hey, are you there, Folio?"),
            ("speech", "I heard Folio say hello"),
            ("speech", "Foliology"),
            ("speech", "Hey, Fólio,  "),
            ("speech", "@Folio leave"),
        ]:
            self.assertEqual(await self.event(text, source), {})
        self.provider.assert_not_called()

    async def test_only_the_addressed_task_reaches_freefall_unchanged(self):
        task = 'Escreva "1 + 2 = 3".\nMantenha  dois espaços!'
        for prefix in ("Hey, Fólio, ", "hey folio ", "Folio: ", "FÓLIO. "):
            self.assertEqual(await self.event(prefix + task, "speech"), {"task": task})
        self.assertEqual(await self.event("  @FoLiO\t" + task), {"task": task})
        for call in self.provider.return_value.calls:
            self.assertEqual(call["images"], 0)
            system, message = call["messages"]
            self.assertNotIn(task, system.content)
            payload = json.loads(message.content)
            self.assertEqual(payload["text"], task)
            self.assertIsNone(payload["state"])
            self.assertEqual(payload["questions"][0]["name"], "meet_action")

    async def test_only_structured_control_names_can_leave_the_model(self):
        for tool in ["share_screen", "stop_sharing", "start_desktop", "leave"]:
            self.provider.return_value = FakeProvider(script=decision(tool, task="injected"))
            self.assertEqual(await self.event("@Folio request"), {"tool": tool})
        self.provider.return_value = FakeProvider(script=decision("desktop_task", tool="leave"))
        self.assertEqual(await self.event("@Folio leave"), {"task": "leave"})

    async def test_control_requires_an_unambiguous_decision(self):
        scores = dict.fromkeys(intake.ACTION.options, 0.0)
        for chance in (0.0, 0.5, 1.0):
            scores.update(leave=chance, desktop_task=1.0 - chance)
            self.provider.return_value = FakeProvider(script=decision("leave", probabilities=scores))
            expected = {"tool": "leave"} if chance == 1.0 else {"status": "error"}
            self.assertEqual(await self.event("@Folio request"), expected)

    async def test_missing_provider_and_failures_never_fall_back_to_actions(self):
        self.provider.return_value = None
        self.assertEqual(await self.event("@Folio leave"), {"status": "unconfigured"})
        for reply in ['@Folio leave', '{"answers":[]}', decision("delete"), decision("leave", probabilities={})]:
            self.provider.return_value = FakeProvider(script=reply)
            self.assertEqual(await self.event("@Folio leave"), {"status": "error"})
        self.provider.side_effect = TimeoutError("private error")
        self.assertEqual(await self.event("@Folio private task"), {"status": "error"})

    async def test_only_one_bounded_json_event_is_accepted(self):
        event = {"source": "chat", "text": "@Folio hello"}
        for raw in (b"", b"{", b"\xff", json.dumps(event).encode() * 2):
            self.assertEqual(await self.run_script(raw), {"status": "error"})
        for item in [[], {}, {**event, "id": 42}, {**event, "source": "other"},
                     {**event, "enabled": True}, {**event, "text": ["@Folio leave"]},
                     {**event, "text": "invalid\0text"}]:
            self.assertEqual(await self.run_script(json.dumps(item).encode()), {"status": "error"})
        for text in ["@Folio " + "a" * 1001, "@Folio " + "🙂" * 501, "a" * intake.MAX_BODY]:
            self.assertEqual(await self.event(text), {"status": "error"})
        self.provider.assert_not_called()

    def test_provider_uses_only_the_dedicated_key(self):
        env = {"FREEFALL_PROVIDER": "openrouter:example/model", "OPENROUTER_API_KEY": "unused"}
        with patch.object(intake, "os", SimpleNamespace(environ=env)), patch.object(intake, "get_provider") as load:
            self.assertIsNone(intake.provider())
            env["FREEFALL_API_KEY"] = "fixture"
            intake.provider()
            spec, config = load.call_args.args
            self.assertEqual(spec, "openrouter:example/model")
            self.assertEqual(config.key_envs, {"openrouter": ["FREEFALL_API_KEY"]})
            for spec in ("fake:demo", "openrouter:", ""):
                env["FREEFALL_PROVIDER"] = spec
                self.assertIsNone(intake.provider())
            load.assert_called_once()


if __name__ == "__main__":
    unittest.main()
