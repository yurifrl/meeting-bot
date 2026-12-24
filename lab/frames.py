"""Send real desktop observations to one local presenter. No network listener."""
import base64
import json
import os
import subprocess
import sys
import select
from desk import Desk

desk = Desk()
try:
    while True:
        image = desk.frame()
        if image:
            print(json.dumps(dict(frame=base64.b64encode(image).decode())), flush=True)
        if select.select([sys.stdin], [], [], .35)[0]:
            line = sys.stdin.readline()
            if not line:
                break
            if line.strip() == "step":
                name=os.environ.get("FOLIO_CONTAINER","folio-board")
                check=subprocess.run(["container","exec",name,"xdotool","getactivewindow","getwindowname"],capture_output=True,text=True)
                if check.stdout.strip()!="Folio whiteboard":
                    print(json.dumps(dict(result=dict(status="Bring the meeting board to the front first"))),flush=True)
                    continue
                reply = desk.add_step()
                print(json.dumps(dict(result=reply)), flush=True)
                if reply.get("status") == "reviewing":
                    break
finally:
    desk.close()
