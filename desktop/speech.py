import io
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
PAUSE_MS = 850


def rows(segments):
    # Whisper may emit one sentence spanning two turns. Keep the real pause
    # visible to the Listener even when both requests share a decode window.
    for segment in segments:
        if not segment.words:
            yield dict(start=segment.start, end=segment.end, text=segment.text.strip())
            continue
        words = segment.words
        first = 0
        for i, word in enumerate(words, 1):
            if i == len(words) or round((words[i].start - word.end) * 1000) >= PAUSE_MS:
                yield dict(start=words[first].start, end=word.end,
                           text="".join(w.word for w in words[first:i]).strip())
                first = i


class Speech(BaseHTTPRequestHandler):
    def do_POST(self):
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 16_000_000:
            return self.send_error(413)
        try:
            meet = (os.getenv("FOLIO_DESKTOP_SPEECH") == "1" or
                    self.headers.get("X-Folio-Source") == "meet")
            segments, info = self.server.model.transcribe(
                io.BytesIO(self.rfile.read(size)), beam_size=2, vad_filter=True,
                word_timestamps=meet,
                vad_parameters={"min_silence_duration_ms": PAUSE_MS} if meet else None,
            )
            result = dict(language=info.language, segments=list(rows(segments)))
        except Exception:
            return self.send_error(422)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(result).encode())


if __name__ == "__main__":
    from faster_whisper import WhisperModel

    model = WhisperModel(os.getenv("MODEL", "base"), device="cpu",
                         compute_type="int8", cpu_threads=2, local_files_only=True)
    with HTTPServer((os.getenv("BIND", "127.0.0.1"), 4783), Speech) as server:
        server.model = model
        server.serve_forever()
