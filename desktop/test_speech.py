import unittest
from types import SimpleNamespace as Segment

from speech import rows


class SpeechTest(unittest.TestCase):
    def test_separate_requests_inside_one_segment(self):
        words = [Segment(start=start, end=end, word=text) for start, end, text in [
            (0, 0.4, " Hey Folio,"), (0.6, 1.0, " draw."),
            (1.85, 2.1, " Folio,"), (2.3, 3.1, " save it."),
        ]]
        self.assertEqual(list(rows([Segment(words=words)])), [
            dict(start=0, end=1.0, text="Hey Folio, draw."),
            dict(start=1.85, end=3.1, text="Folio, save it."),
        ])

    def test_unaligned_segments_keep_their_text_and_timing(self):
        row = dict(start=0.7, end=1.1, text="Olá!")
        self.assertEqual(list(rows([Segment(words=None, **row)])), [row])


if __name__ == "__main__":
    unittest.main()
