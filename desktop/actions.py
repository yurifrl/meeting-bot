"""Translate one Freefall instant command into bounded TailRemote input."""

import sys

from freefall import instant

# Use browser key codes, just like manual input from the desktop canvas.
KEYS = {
    ("return",): "Enter",
    ("tab",): "Tab",
    ("escape",): "Escape",
    ("home",): "Home",
    ("end",): "End",
    ("left",): "ArrowLeft",
    ("right",): "ArrowRight",
    ("up",): "ArrowUp",
    ("down",): "ArrowDown",
    ("control", "s"): "KeyS",
    ("control", "z"): "KeyZ",
    ("control", "tab"): "Tab",
    ("control", "shift", "tab"): "Tab",
    ("control", "="): "Equal",
    ("control", "-"): "Minus",
}


def inputs(phrase):
    if not phrase.isprintable() or len(phrase.encode()) > 360:
        return []
    intent = instant.match(phrase, platform="linux")
    if not intent:
        return []
    if intent.kind == "type" and intent.text.isprintable():
        return ["text " + intent.text]
    if intent.kind == "click":
        button = 2 if intent.button == "right" else 0
        return [f"button {button} 1", f"button {button} 0"] * intent.count
    if intent.kind == "scroll":
        # Let Freefall size page scrolls for the captured Sway frame.
        dy = int(instant.plan(intent, 1280, 720)[0].split()[-1])
        return [f"wheel 0 {dy}"] if abs(dy) <= 4000 else []
    if intent.kind == "press" and intent.keys in KEYS:
        key = KEYS[intent.keys]
        mods = 2 * ("control" in intent.keys) + ("shift" in intent.keys)
        return [f"key 1 {mods} {key}", f"key 0 {mods} {key}", "release"]
    return []


if __name__ == "__main__":
    for line in inputs(sys.stdin.read()):
        print(line)
