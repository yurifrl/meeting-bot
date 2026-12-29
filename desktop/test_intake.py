"""Offline tests of the desktop's single-event script and real Freefall parser."""

import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest.mock import Mock, patch

from freefall.providers.fake import FakeProvider

import intake


def decision(choice, work=0, **extra):
    return json.dumps({"answers": [
        {"name": "meet_action", "type": "choice", "choice": choice, **extra},
        {"name": "computer_work", "type": "predicate", "probability": work},
    ]})


class IntakeTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.provider = Mock(return_value=FakeProvider(script=decision("none", work=1), chunk=3))

    async def run_script(self, raw):
        stdin = SimpleNamespace(buffer=io.BytesIO(raw))
        output, errors = io.StringIO(), io.StringIO()
        with patch.object(intake, "provider", self.provider), patch("sys.stdin", stdin), \
                redirect_stdout(output), redirect_stderr(errors):
            await intake.main()
        self.assertEqual(errors.getvalue(), "")
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        return json.loads(output.getvalue())

    async def event(self, text, source="chat", **fields):
        return await self.run_script(json.dumps({"source": source, "text": text, **fields}).encode())

    async def test_only_explicit_admin_recordings_work_without_a_wake_word(self):
        task = "Add a new column to the table."
        self.assertEqual(await self.event(task, "speech"), {})
        self.assertEqual(await self.event(task, "chat"), {})
        self.provider.assert_not_called()
        for text in (task, "Hey Folio, " + task):
            self.assertEqual(await self.event(text, "admin_voice"),
                             {"tool": "desktop_task", "task": task})

    async def test_ordinary_content_never_reaches_a_provider(self):
        for source, text in [
            ("chat", "we mentioned @Folio elsewhere"),
            ("chat", "Hey Folio, say hello"),
            ("chat", "@FolioBot do something"),
            ("chat", "@Folio   "),
            ("chat", "@Folio: "),
            ("chat", "@Folio, "),
            ("chat", "They wrote @Folio: start"),
            ("speech", "hey, are you there, Folio?"),
            ("speech", "I heard Folio say hello"),
            ("speech", "Hey, photo. Please open this."),
            ("speech", "Foliology"),
            ("speech", "folio.example.org"),
            ("speech", "Hey, Fólio,  "),
            ("speech", "@Folio leave"),
        ]:
            self.assertEqual(await self.event(text, source), {})
            self.assertEqual(await self.event(text, source, context={"sharing": True, "starting": False}), {})
        self.provider.assert_not_called()

    async def test_only_the_addressed_task_reaches_freefall_unchanged(self):
        task = 'Escreva "1 + 2 = 3".\nMantenha  dois espaços!'
        expected = {"tool": "desktop_task", "task": task}
        for prefix in ("Hey, Fólio, ", "hey folio ", "Folio: ", "FÓLIO. ", "Folio,",
                       "Ei, Fólio, ", "Oi Folio ", "Olá, Folio! "):
            self.assertEqual(await self.event(prefix + task, "speech"), expected)
        for prefix in ("  @FoLiO\t", "@Folio: ", "@Folio,", "@Fólio:"):
            self.assertEqual(await self.event(prefix + task + "  "), expected)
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
        self.provider.return_value = FakeProvider(script=decision("none", work=1, tool="leave"))
        self.assertEqual(await self.event("@Folio leave"), {"tool": "desktop_task", "task": "leave"})

    async def test_combined_request_preserves_original_task_and_separates_state(self):
        task = "Apresente sua tela e escreva um poema."
        context = {"sharing": False, "starting": True}
        self.provider.return_value = FakeProvider(
            script=decision("share_screen", work=0.99, tool="leave", task="model rewrite"), chunk=2
        )
        result = await self.event("Hey, Folio, " + task, "speech", context=context)
        self.assertEqual(result, {"tool": "share_and_task", "task": task})
        (call,) = self.provider.return_value.calls
        payload = json.loads(call["messages"][-1].content)
        self.assertEqual(payload["text"], task)
        self.assertEqual(payload["state"], {**context, "pending": False})
        self.assertCountEqual(payload["questions"][0]["options"], [
            "share_screen", "stop_sharing", "start_desktop", "leave", "none"
        ])

    async def test_one_model_call_judges_sharing_and_work_independently(self):
        task = "Sort the table by date, save it and share your screen with this call."
        for starting, pending in [(True, False), (True, True), (False, False)]:
            context = {"sharing": False, "starting": starting, "pending": pending}
            for control, work, expected in [
                ("share_screen", 0.99, {"tool": "share_and_task", "task": task}),
                ("share_screen", 0.01, {"tool": "share_screen"}),
                ("none", 0.99, {"tool": "desktop_task", "task": task}),
                ("none", 0.01, {}),
            ]:
                self.provider.return_value = FakeProvider(script=decision(control, work))
                result = await self.event("@Folio " + task, context=context)
                self.assertEqual(result, expected)
                (call,) = self.provider.return_value.calls
                payload = json.loads(call["messages"][-1].content)
                self.assertEqual(payload["text"], task)
                self.assertEqual(payload["state"], context)
                self.assertEqual([(q["name"], q["type"]) for q in payload["questions"]],
                                 [("meet_action", "choice"), ("computer_work", "predicate")])

    async def test_control_never_falls_back_to_computer_work(self):
        context = {"sharing": False, "starting": True, "pending": True}
        for tool in ("stop_sharing", "leave", "cancel_pending", "start_desktop"):
            for probability in (0.5, 1):
                self.provider.return_value = FakeProvider(script=decision(tool, probability))
                result = await self.event("@Folio request", context=context)
                self.assertEqual(result, {"tool": tool})

    async def test_missing_ambiguous_or_invalid_work_never_grants_input(self):
        context = {"sharing": False, "starting": True, "pending": True}
        for tool in ("share_screen", "none", "replace_pending"):
            for probability in (0.21, 0.5, 0.79, 1.1, True, None):
                self.provider.return_value = FakeProvider(script=decision(tool, probability))
                self.assertEqual(await self.event("@Folio request", context=context), {"status": "error"})
        missing = json.loads(decision("share_screen"))["answers"][:1]
        for reply in [json.dumps({"answers": missing}), decision("replace_pending", 0),
                      decision("share_and_task", 1), decision("desktop_task", 1)]:
            self.provider.return_value = FakeProvider(script=reply)
            self.assertEqual(await self.event("@Folio request", context=context), {"status": "error"})

    async def test_context_does_not_authorize_sharing_or_rewrite_a_control(self):
        for sharing, starting in ((True, False), (False, True), (False, False)):
            context = {"sharing": sharing, "starting": starting}
            self.provider.return_value = FakeProvider(script=decision("none", work=1))
            result = await self.event("@Folio: Organize these files", context=context)
            self.assertEqual(result, {"tool": "desktop_task", "task": "Organize these files"})
            self.provider.return_value = FakeProvider(script=decision("stop_sharing"))
            self.assertEqual(await self.event("@Folio, cancel it", context=context), {"tool": "stop_sharing"})

    async def test_pending_task_can_be_canceled_or_replaced_without_rewriting_it(self):
        context = {"sharing": False, "starting": True, "pending": True}
        task = 'Faça isto em vez disso: escreva "Bom dia!".'
        for tool in ("cancel_pending", "replace_pending"):
            self.provider.return_value = FakeProvider(script=decision(
                tool, work=1 if tool == "replace_pending" else 0, task="injected"
            ))
            request = task if tool == "replace_pending" else "Cancele a tarefa que está aguardando."
            result = await self.event("Fólio, " + request, "speech", context=context)
            expected = {"tool": tool}
            if tool == "replace_pending":
                expected["task"] = task
            self.assertEqual(result, expected)
            (call,) = self.provider.return_value.calls
            payload = json.loads(call["messages"][-1].content)
            self.assertEqual(payload["state"], context)
            self.assertEqual(payload["text"], request)
            self.assertCountEqual(payload["questions"][0]["options"],
                                  [*intake.ACTION.options, "cancel_pending", "replace_pending"])

    async def test_pending_choices_are_rejected_without_outstanding_work(self):
        context = {"sharing": False, "starting": True}
        for fields in ({}, {"context": context}, {"context": {**context, "pending": False}}):
            for tool in ("cancel_pending", "replace_pending"):
                self.provider.return_value = FakeProvider(script=decision(tool))
                self.assertEqual(await self.event("@Folio change it", **fields), {"status": "error"})
                (call,) = self.provider.return_value.calls
                payload = json.loads(call["messages"][-1].content)
                self.assertNotIn(tool, payload["questions"][0]["options"])

    async def test_context_accepts_only_known_boolean_flags(self):
        for context in [
            None, False, [], {}, {"sharing": True}, {"starting": False},
            {"sharing": 1, "starting": False}, {"sharing": False, "starting": "true"},
            {"sharing": False, "starting": True, "pending": 1},
            {"sharing": False, "starting": True, "pending": "false"},
            {"sharing": False, "starting": True, "pending": True, "id": 42},
            {"sharing": False, "starting": False, "history": "private"},
        ]:
            self.assertEqual(await self.event("@Folio start", context=context), {"status": "error"})
        self.provider.assert_not_called()

    async def test_control_requires_an_unambiguous_decision(self):
        scores = dict.fromkeys(intake.ACTION.options, 0.0)
        for chance in (0.0, 0.5, 0.79, 1.0):
            scores.update(share_screen=chance, none=1.0 - chance)
            self.provider.return_value = FakeProvider(script=decision("share_screen", 1, probabilities=scores))
            expected = {"tool": "share_and_task", "task": "request"} if chance == 1.0 else {"status": "error"}
            self.assertEqual(await self.event("@Folio request"), expected)
        self.provider.return_value = FakeProvider(script=decision("share_screen", 1, confidence=0.5))
        self.assertEqual(await self.event("@Folio request"), {"status": "error"})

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
