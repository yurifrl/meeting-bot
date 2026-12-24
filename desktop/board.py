"""A native client of the meeting canvas. The app owns document revisions."""
import json
import subprocess
import sys
import tkinter as tk

root = tk.Tk()
root.title("Folio whiteboard")
root.geometry("1280x720+0+0")
root.configure(bg="#f6f7f0")
root.attributes("-fullscreen", True)
ink = "#203e32"


def label(text, x, y, size):
    widget = tk.Label(root, text=text, font=("DejaVu Sans", size), fg=ink, bg="#f6f7f0")
    widget.place(x=x, y=y)
    return widget


label("FOLIO    /    SHARED DESKTOP", 52, 30, 12)
label("Meeting board", 50, 68, 29)
status = label("Connecting…", 52, 675, 12)
entry = tk.Entry(root, font=("DejaVu Sans", 16), fg=ink)
entry.place(x=54, y=144, width=949, height=48)
canvas = tk.Canvas(root, bg="#fffefa", highlightthickness=1, highlightbackground="#cbd5cc")
canvas.place(x=54, y=224, width=1172, height=442)
colors = ["#dbeada", "#f7e6c5", "#e0e6fa"]
revision = -1
blocks = []
dragging = None


def send(change):
    if revision >= 0:
        status.config(text="Saving…")
        print(json.dumps(dict(change, revision=revision)), flush=True)


def add(_=None):
    send(dict(label=entry.get().strip()[:100] or f"Step {len(blocks)+1}"))
    entry.delete(0, "end")


def paint():
    canvas.delete("all")
    previous = None
    for i, block in enumerate(blocks):
        x, y = block["x"]*11.7, block["y"]*4.4
        center = (x+135, y+39)
        if previous:
            line = canvas.create_line(*previous, *center, width=3, fill="#869a87")
            canvas.tag_lower(line)
        previous = center
        tag = f"step{i}"
        canvas.create_rectangle(x, y, x+270, y+78, fill=colors[i%3], width=0, tags=tag)
        canvas.create_text(*center, text=block["label"][:48], width=245,
                           font=("DejaVu Sans", 13), fill=ink, tags=tag)
        canvas.tag_bind(tag, "<ButtonPress-1>", lambda e, n=i: grab(n))


def grab(index):
    global dragging
    dragging = index


def move(event):
    if dragging is not None:
        blocks[dragging].update(x=max(0, min(76, (event.x-135)/11.7)),
                                y=max(0, min(80, (event.y-39)/4.4)))
        paint()


def drop(_):
    global dragging
    if dragging is not None:
        send(dict(index=dragging, x=blocks[dragging]["x"], y=blocks[dragging]["y"]))
        dragging = None


def receive(pipe, _):
    global blocks, revision, dragging
    line = pipe.readline()
    if not line:
        root.destroy()
        return
    doc = json.loads(line)
    dragging = None
    blocks, revision = doc["content"], doc["revision"]
    status.config(text=doc.get("notice", f"Saved   /   Revision {revision}     ·     Alt + Tab to switch windows"))
    paint()


def launch(command):
    root.attributes("-fullscreen", False)
    root.lower()
    subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)


for i, (name, command) in enumerate([("Editor", ["mousepad"]), ("Files", ["thunar"]),
                                   ("Browser", ["netsurf-gtk", "about:blank"]), ("Terminal", ["xterm"])]):
    tk.Button(root, text=name, command=lambda cmd=command: launch(cmd),
              bg="#f6f7f0", fg=ink).place(x=694+i*135, y=60, width=125, height=42)
tk.Button(root, text="+   Add step", command=add, bg=ink, fg="white",
          font=("DejaVu Sans", 15)).place(x=1020, y=144, width=205, height=48)
entry.bind("<Return>", add)
canvas.bind("<B1-Motion>", move)
canvas.bind("<ButtonRelease-1>", drop)
root.createfilehandler(sys.stdin, tk.READABLE, receive)
root.after(1000, entry.focus_force)
root.mainloop()
