import io
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from faster_whisper import WhisperModel

model = WhisperModel(os.getenv("MODEL", "base"), device="cpu",
                     compute_type="int8", cpu_threads=2, local_files_only=True)


class Speech(BaseHTTPRequestHandler):
    def do_POST(self):
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 16_000_000:
            return self.send_error(413)
        try:
            segments, info = model.transcribe(io.BytesIO(self.rfile.read(size)),
                                               beam_size=2, vad_filter=True)
            result = dict(language=info.language, segments=[
                dict(start=s.start, end=s.end, text=s.text.strip()) for s in segments])
        except Exception:
            return self.send_error(422)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(result).encode())


HTTPServer((os.getenv("BIND", "127.0.0.1"), 4783), Speech).serve_forever()
