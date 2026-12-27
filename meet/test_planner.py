import unittest

from freefall.providers.fake import FakeProvider
from planner import compose


class PlannerTest(unittest.IsolatedAsyncioTestCase):
    async def test_streamed_document(self):
        model = FakeProvider(script='say "Uma janela"\nsay "se abre."\n', chunk=1)
        text = await compose("Write two lines", model)
        self.assertEqual(text, "Uma janela\nse abre.")
        self.assertEqual(len(model.calls), 1)
        self.assertEqual(model.calls[0]["images"], 0)
        self.assertTrue(any("Write two lines" in m.content for m in model.calls[0]["messages"]))

    async def test_no_arbitrary_input(self):
        model = FakeProvider(script='type "unsafe"\nopen "Terminal"\ndone "successful"\n')
        with self.assertRaises(RuntimeError):
            await compose("Try a command", model)

    async def test_no_empty_or_large_request(self):
        model = FakeProvider()
        for request in [None, "", " " * 3, "a" * 1001]:
            with self.assertRaises(ValueError):
                await compose(request, model)
        self.assertFalse(model.calls)


if __name__ == "__main__":
    unittest.main()
