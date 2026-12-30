import io
import json
import os
import socket
import struct
import unittest
import wave
from unittest.mock import patch

from debugger import AudioLink, Clip, MAX_BYTES, MEET, PLAY, RATE, STOP, VIEWER, frames, transcribe


class SpeechDebuggerTest(unittest.TestCase):
    def test_fragmented_and_combined_inputs(self):
        data = bytearray(b"\0\0")
        self.assertEqual(list(frames(data)), [])
        data.extend(b"\0\3\1\x11")
        self.assertEqual(list(frames(data)), [])
        data.extend(b"\x22\0\0\0\3\2\x33\x44")
        self.assertEqual(list(frames(data)), [(MEET, b"\x11\x22"), (VIEWER, b"\x33\x44")])
        self.assertFalse(data)
        for size in (0, 1, 4, 1_048_579):
            with self.assertRaises(ValueError):
                list(frames(bytearray(struct.pack(">I", size))))

    def test_only_selected_audio_and_first_twenty_seconds(self):
        clip = Clip(MEET)
        clip.append(VIEWER, b"\x00\x80")
        self.assertFalse(clip.pcm)
        clip.append(MEET, struct.pack("<hh", 200, -400))
        clip.append(MEET, struct.pack("<h", -22000))
        clip.append(MEET, bytes(MAX_BYTES))
        clip.append(MEET, b"\x00\x80")
        self.assertEqual(clip.duration, 20)
        self.assertEqual(clip.peak, 22000)
        self.assertEqual(clip.peaks[0], 22000)
        self.assertEqual(len(clip.peaks), 4000)

    @patch.dict(os.environ, {"XDG_RUNTIME_DIR": "/unused"})
    def test_playback_and_disconnect(self):
        link = AudioLink()
        link.sock, server = socket.socketpair()
        self.addCleanup(link.close)
        self.addCleanup(server.close)
        link.sock.setblocking(False)
        server.settimeout(1)
        link.send(PLAY, b"\x04\x05")
        link.send(STOP)
        self.assertEqual(server.recv(12), b"\0\0\0\3\3\4\5\0\0\0\1\4")
        server.sendall(b"\0\0\0\3\2\x01")
        self.assertEqual(list(link.poll()), [])
        server.close()
        self.assertEqual(list(link.poll()), [])
        self.assertFalse(link.input)
        self.assertIsNone(link.sock)

    @patch("debugger.http.client.HTTPConnection")
    def test_local_decoder_receives_exact_wav(self, connection):
        response = connection.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({
            "language": "pt",
            "segments": [{"start": 0.1, "end": 0.9, "text": " Olá "}]
        })
        pcm = b"\x01\x80" * RATE
        self.assertEqual(transcribe(pcm), ("pt", [("00:00.1 – 00:00.9", "Olá")]))
        connection.assert_called_once_with("127.0.0.1", 4783, timeout=30)
        method, path, body, headers = connection.return_value.request.call_args.args
        self.assertEqual((method, path, headers["Content-Type"]), ("POST", "/", "audio/wav"))
        with wave.open(io.BytesIO(body)) as audio:
            self.assertEqual(audio.getparams()[:4], (1, 2, RATE, RATE))
            self.assertEqual(audio.readframes(RATE), pcm)
        response.status = 503
        with self.assertRaises(OSError):
            transcribe(pcm)


if __name__ == "__main__":
    unittest.main()
