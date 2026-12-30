"""Speech Debugger runs in the meeting desktop. Clips never touch the filesystem."""
import http.client
import io
import json
import math
import os
import re
import socket
import struct
import threading
import time
import wave

MEET, VIEWER, PLAY, STOP = 1, 2, 3, 4
RATE = 16000
SECONDS = 20
MAX_BYTES = SECONDS * RATE * 2


def stamp(seconds):
    return f"00:{seconds:04.1f}"


def transcribe(pcm):
    """Use the same warm offline decoder as /speech, without issuing any commands."""
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", ""))
        wav.writeframes(pcm)
    connection = http.client.HTTPConnection("127.0.0.1", 4783, timeout=30)
    try:
        connection.request("POST", "/", audio.getvalue(),
                           {"Content-Type": "audio/wav", "X-Folio-Source": "meet"})
        response = connection.getresponse()
        if response.status != 200:
            raise OSError("Decoder unavailable")
        result = json.loads(response.read(65536))
    finally:
        connection.close()
    language = result["language"]
    if not re.fullmatch("[a-z]{2,3}", language):
        raise ValueError("Invalid language")
    lines = []
    for segment in result["segments"]:
        start, end, text = segment["start"], segment["end"], segment["text"].strip()
        if not 0 <= start <= end < 60:
            raise ValueError("Invalid timestamps")
        if text:
            lines.append((f"{stamp(start)} – {stamp(end)}", text))
    return language, lines


def frames(buffer):
    """Consume complete messages only. One socket read can span several batches."""
    while len(buffer) >= 4:
        size, = struct.unpack_from(">I", buffer)
        if not 3 <= size <= 1_048_577 or size % 2 == 0:
            raise ValueError("Invalid PCM frame")
        if len(buffer) < 4 + size:
            return
        source, pcm = buffer[4], buffer[5:4 + size]
        del buffer[:4 + size]
        yield source, pcm


class AudioLink:
    """A nonblocking, local-only link. Never replay buffered audio after reconnect."""
    def __init__(self):
        self.path = os.path.join(os.environ["XDG_RUNTIME_DIR"], "debug-audio.sock")
        self.sock = None
        self.retry = 0
        self.input = bytearray()
        self.output = bytearray()

    def close(self):
        if self.sock:
            self.sock.close()
            self.sock = None
        self.input.clear()
        self.output.clear()
        self.retry = time.monotonic() + 1

    def send(self, kind, pcm=b""):
        if not self.sock:
            return
        if len(self.output) + len(pcm) > 2 * MAX_BYTES + 64:
            self.close()
            return
        self.output.extend(struct.pack(">IB", len(pcm) + 1, kind))
        self.output.extend(pcm)
        self.flush()

    def flush(self):
        if self.output:
            try:
                written = self.sock.send(self.output)
                del self.output[:written]
            except BlockingIOError:
                pass
            except OSError:
                self.close()

    def poll(self):
        try:
            if not self.sock:
                if time.monotonic() < self.retry:
                    return
                self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.sock.setblocking(False)
                self.sock.connect(self.path)
            self.flush()
            if self.sock:
                data = self.sock.recv(131072)
                if not data:
                    self.close()
                    return
                self.input.extend(data)
                yield from frames(self.input)
        except BlockingIOError:
            pass
        except (OSError, ValueError):
            self.close()


class Clip:
    def __init__(self, source):
        self.source = source
        self.pcm = bytearray()
        self.peaks = []
        self.peak = 0

    @property
    def duration(self):
        return len(self.pcm) / (2 * RATE)

    def append(self, source, data):
        if source != self.source:
            return
        # Reduce to 5 ms peaks once. Playback repaints need no PCM scans.
        window = RATE // 200
        first = len(self.pcm) // (2 * window)
        self.pcm.extend(data[:MAX_BYTES - len(self.pcm)])
        samples = memoryview(self.pcm).cast("h")
        del self.peaks[first:]
        for i in range(first * window, len(samples), window):
            values = samples[i:i + window]
            peak = max(max(values), -min(values))
            self.peaks.append(peak)
            self.peak = max(self.peak, peak)


CSS = b"""
window { background: #f6f7f1; color: #173c32; }
* { font-family: "DejaVu Sans"; font-size: 13px; }
#title { font-size: 20px; font-weight: bold; }
#label { font-weight: bold; }
#clock { font-family: "DejaVu Sans Mono"; font-weight: bold; }
#muted { font-size: 12px; color: #48645a; }
button { color: #183c33; background: #ffffff; border: 1px solid #c7d5cb;
  border-radius: 7px; min-height: 26px; padding: 3px 12px; box-shadow: none;
  text-shadow: none; }
button:hover { background: #e3efe6; }
button:checked, #decode { background: #205943; color: white; border-color: #205943; }
#record { color: #9f3529; font-weight: bold; }
#record:disabled { background: #f2e5de; color: #96615a; }
button:disabled, #decode:disabled { color: #798a81; background: #edf0ea; }
#copy { min-height: 22px; padding: 1px 9px; font-size: 12px; }
textview text { background: #ffffff; color: #173c32; }
"""


class Debugger:
    def __init__(self, app):
        from gi.repository import Gdk, GLib, Gtk
        self.link = AudioLink()
        self.clip = Clip(MEET)
        self.recording = self.playing = self.busy = False
        self.position = 0
        self.result = ""
        self.state = "Idle"
        self.connected = False
        self.window = Gtk.ApplicationWindow(application=app)
        self.window.set_default_size(780, 400)
        self.window.connect("destroy", self.close)
        self.clipboard = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
        self.idle_add = GLib.idle_add
        style = Gtk.CssProvider()
        style.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_screen(
            self.window.get_screen(), style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        keys = Gtk.AccelGroup()
        self.window.add_accel_group(keys)

        panel = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=7, border_width=14)
        self.window.add(panel)

        def row():
            box = Gtk.Box(spacing=8)
            panel.pack_start(box, False, False, 0)
            return box

        def label(box, text="", name="muted", expand=False):
            widget = Gtk.Label(label=text, xalign=0, name=name)
            box.pack_start(widget, expand, expand, 0)
            return widget

        def action(box, widget, shortcut, callback):
            key, mods = Gtk.accelerator_parse("<Control>" + shortcut)
            widget.add_accelerator("clicked", keys, key, mods, Gtk.AccelFlags.VISIBLE)
            widget.set_tooltip_text(Gtk.accelerator_get_label(key, mods))
            widget.connect("clicked", lambda _: callback())
            box.pack_start(widget, False, False, 0)
            return widget

        header = row()
        label(header, "Speech Debugger", "title", True)
        label(header, "Source")
        self.meet = Gtk.RadioButton.new_with_label_from_widget(None, "Meet")
        self.mic = Gtk.RadioButton.new_with_label_from_widget(self.meet, "Viewer mic")
        for radio, key in [(self.meet, "1"), (self.mic, "2")]:
            radio.set_mode(False)
            action(header, radio, key, self.select)
        self.wave = Gtk.DrawingArea()
        self.wave.set_size_request(-1, 90)
        self.wave.connect("draw", self.draw)
        self.wave.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
        self.wave.connect("button-press-event", self.seek)
        self.wave.set_tooltip_text("Click the waveform to seek")
        panel.pack_start(self.wave, False, False, 0)
        info = row()
        self.clock = label(info, name="clock", expand=True)
        self.level = label(info)
        label(info, "16 kHz   /   Mono   /   PCM 16")
        controls = row()
        self.record_btn = action(controls, Gtk.Button(label="● Record", name="record"),
                                 "r", self.record)
        self.stop_btn = action(controls, Gtk.Button(label="Stop"), "s", self.stop)
        self.play_btn = action(controls, Gtk.Button(label="Play"), "p", self.play)
        self.clear_btn = action(controls, Gtk.Button(label="Clear"), "l", self.clear)
        label(controls, expand=True)
        self.decode_btn = action(controls, Gtk.Button(label="Transcribe", name="decode"),
                                 "t", self.decode)
        self.hint = label(row(), expand=True)
        caption = row()
        label(caption, "Transcript", "label")
        self.language = label(caption, expand=True)
        label(caption, "Whisper Base  ·  On this desktop")
        self.copy_btn = action(caption, Gtk.Button(label="Copy", name="copy"),
                               "<Shift>c", self.copy)
        scroll = Gtk.ScrolledWindow()
        scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        view = Gtk.TextView(editable=False, cursor_visible=False, wrap_mode=Gtk.WrapMode.WORD_CHAR,
                            left_margin=10, right_margin=10, top_margin=8, bottom_margin=8,
                            pixels_below_lines=3)
        self.text = view.get_buffer()
        self.timestamp = self.text.create_tag("timestamp", foreground="#527569",
                                              family="DejaVu Sans Mono", scale=0.9)
        scroll.add(view)
        panel.pack_start(scroll, True, True, 0)
        keys.connect(Gdk.KEY_q, Gdk.ModifierType.CONTROL_MASK, Gtk.AccelFlags.VISIBLE,
                     lambda *_: self.window.close() or True)
        self.clear()
        self.update("Connecting to desktop audio…")
        self.timer = GLib.timeout_add(40, self.tick)
        self.window.show_all()

    def select(self):
        if (self.clip.source == MEET) != self.meet.get_active():
            self.clear()

    def update(self, message=None):
        if message is not None:
            self.hint.set_text(message)
        available = bool(self.clip.pcm) and not self.recording
        self.meet.set_sensitive(not self.recording)
        self.mic.set_sensitive(not self.recording)
        self.record_btn.set_sensitive(self.connected and not (self.playing or self.recording))
        self.stop_btn.set_sensitive(self.recording or self.playing)
        self.play_btn.set_sensitive(bool(self.connected and available))
        self.play_btn.set_label("Pause" if self.playing else "Play")
        self.clear_btn.set_sensitive(available or self.recording)
        self.decode_btn.set_sensitive(available and not self.busy and not self.playing)
        self.copy_btn.set_sensitive(bool(self.result))
        state = "Playing" if self.playing else self.state
        if not self.connected and not self.clip.pcm:
            state = "Connecting"
        self.window.set_title("Speech Debugger · " + state)
        self.refresh()

    def refresh(self):
        duration = self.clip.duration
        at, end = (duration, SECONDS) if self.recording else (self.position, duration)
        self.clock.set_text(f"{stamp(at)}  /  {stamp(end)}")
        peak = self.clip.peak
        self.level.set_text(f"Peak {20 * math.log10(peak / 32768):.1f} dBFS" if peak else "")
        self.wave.queue_draw()

    def clear(self):
        self.link.send(STOP)
        self.clip = Clip(MEET if self.meet.get_active() else VIEWER)
        self.playing = self.recording = False
        self.position = 0
        self.state = "Idle"
        self.result = ""
        self.language.set_text("")
        self.text.set_text("Record a clip, then choose Transcribe.")
        self.update("Meet audio arrives in batches after pauses. Record up to 20 seconds."
                    if self.clip.source == MEET else
                    "Enable Mic in the admin desktop viewer before recording. Limit 20 seconds.")

    def close(self, _):
        from gi.repository import GLib
        GLib.source_remove(self.timer)
        self.link.send(STOP)
        self.link.close()
        self.clip = None

    def record(self):
        self.clear()
        self.recording = True
        self.started = time.monotonic()
        self.state = "Recording"
        self.update("Recording… Waiting for a Meet speech batch. Pause after speaking."
                    if self.clip.source == MEET else
                    "Recording… Waiting for audio. Enable Mic in the admin desktop viewer.")

    def stop(self):
        self.link.send(STOP)
        self.position = 0
        if self.recording:
            self.recording = False
            self.state = "Ready" if self.clip.pcm else "Idle"
            if not self.clip.pcm:
                return self.update("No Meet audio received. Check the call and wait through a pause."
                                   if self.clip.source == MEET else
                                   "No viewer audio received. Enable Mic in the admin desktop viewer.")
            if self.clip.peak < 320:
                return self.update("Very quiet input. Check mute and your microphone level.")
            if self.clip.peak >= 32767:
                return self.update("Possible clipping. Reduce your microphone level.")
        self.playing = False
        self.update("Click the waveform to seek. Playback goes to the admin viewer.")

    def play(self):
        if self.playing:
            self.link.send(STOP)
            self.playing = False
            return self.update("Paused. Click the waveform to seek.")
        offset = int(self.position * RATE) * 2
        if offset >= len(self.clip.pcm):
            offset = self.position = 0
        self.link.send(PLAY, self.clip.pcm[offset:])
        self.started = time.monotonic() - self.position
        self.playing = True
        self.update("Playing in the admin viewer.")

    def seek(self, widget, event):
        if self.recording or not self.clip.pcm or event.button != 1:
            return
        position = self.clip.duration * max(0, min(1, event.x / widget.get_allocated_width()))
        if self.playing:
            self.stop()
            self.position = position
            self.play()
        else:
            self.position = position
            self.refresh()

    def tick(self):
        before = len(self.clip.pcm)
        for source, pcm in self.link.poll():
            if self.recording:
                self.clip.append(source, pcm)
        if bool(self.link.sock) != self.connected:
            self.connected = bool(self.link.sock)
            if not self.connected:
                self.stop()
                self.update("Desktop audio disconnected. Reconnecting…")
            elif not self.clip.pcm:
                self.clear()
            else:
                self.update("Desktop audio connected.")
        if self.recording:
            elapsed = time.monotonic() - self.started
            if elapsed >= SECONDS or len(self.clip.pcm) >= MAX_BYTES:
                self.stop()
            elif len(self.clip.pcm) != before:
                self.hint.set_text("Recording… Select Stop when finished.")
                self.refresh()
        elif self.playing:
            self.position = time.monotonic() - self.started
            if self.position >= self.clip.duration:
                self.stop()
            else:
                self.refresh()
        return True

    def decode(self):
        clip = self.clip
        self.busy = True
        self.state = "Transcribing"
        self.update("Transcribing on this desktop…")

        def worker():
            try:
                result = transcribe(clip.pcm)
            except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError):
                result = None
            self.idle_add(self.decoded, clip, result)

        threading.Thread(target=worker, daemon=True).start()

    def decoded(self, clip, result):
        self.busy = False
        if self.clip is None:
            return
        if self.clip is not clip:
            return self.update()
        if result is None:
            self.state = "Error"
            return self.update("Whisper is unavailable. Your clip is ready to retry.")
        language, rows = result
        self.result = " ".join(text for _, text in rows)
        self.language.set_text(language.upper() if rows else "")
        self.text.set_text("")
        if not rows:
            self.state = "No speech"
            return self.update("No clear speech detected. Try another recording.")
        for index, (timestamp, text) in enumerate(rows):
            if index:
                self.text.insert(self.text.get_end_iter(), "\n")
            self.text.insert_with_tags(self.text.get_end_iter(), timestamp + "    ", self.timestamp)
            self.text.insert(self.text.get_end_iter(), text)
        self.state = f"Transcript ({language})"
        self.update("Transcribed on this desktop. Click the waveform to replay a section.")

    def copy(self):
        self.clipboard.set_text(self.result, -1)
        self.hint.set_text("Copied to the desktop clipboard.")

    def draw(self, widget, cr):
        width, height = widget.get_allocated_width(), widget.get_allocated_height()
        cr.set_source_rgb(0.07, 0.20, 0.18)
        cr.paint()
        cr.set_source_rgba(0.72, 0.88, 0.80, 0.17)
        for i in range(1, 10):
            cr.rectangle(width * i // 10, 0, 1, height)
        cr.rectangle(0, height // 2, width, 1)
        cr.fill()
        if not self.clip.pcm:
            return
        fraction = self.clip.duration / SECONDS if self.recording else 1
        cursor = fraction if self.recording else self.position / self.clip.duration
        peaks = self.clip.peaks
        bars = max(1, int(fraction * width / 3))
        for i in range(bars):
            start, end = i * len(peaks) // bars, (i + 1) * len(peaks) // bars
            peak = max(peaks[start:max(start + 1, end)]) / 32768
            radius = max(1, math.sqrt(peak) * (height / 2 - 4))
            if i * 3 < cursor * width:
                cr.set_source_rgb(0.56, 0.93, 0.73)
            else:
                cr.set_source_rgb(0.34, 0.71, 0.63)
            cr.rectangle(i * 3, height / 2 - radius, 2, 2 * radius)
            cr.fill()
        cr.set_source_rgb(1.0, 0.81, 0.43)
        cr.rectangle(min(width - 2, cursor * width), 0, 2, height)
        cr.fill()


if __name__ == "__main__":
    import gi
    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import GLib, Gtk

    def activate(app):
        if app.get_active_window():
            app.get_active_window().present()
        else:
            Debugger(app)

    GLib.set_prgname("org.folio.SpeechDebugger")
    application = Gtk.Application(application_id="org.folio.SpeechDebugger")
    application.connect("activate", activate)
    raise SystemExit(application.run())
