"""Read pixels and submit reviewed input via the isolated DeskDive MCP server."""
import base64
import json
import os
import select
import subprocess
import sys
import time
from pathlib import Path


class Desk:
    def __init__(self):
        self.proc = subprocess.Popen(
            ["container", "exec", "-i", os.environ.get("FOLIO_CONTAINER", "folio-board"), "deskdive", "mcp"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.seq = 0
        self.request("initialize", dict(protocolVersion="2025-03-26",
                     clientInfo=dict(name="folio", version="1"), capabilities={}))
        self.send(dict(method="notifications/initialized"))

    def send(self, obj):
        print(json.dumps(dict(jsonrpc="2.0", **obj)), file=self.proc.stdin, flush=True)

    def request(self, method, params):
        self.seq += 1
        self.send(dict(method=method, params=params, id=self.seq))
        while select.select([self.proc.stdout], [], [], 12)[0]:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("DeskDive stopped")
            msg = json.loads(line)
            if msg.get("id") == self.seq:
                if "error" in msg:
                    raise RuntimeError(msg["error"])
                return msg["result"]
        raise TimeoutError(method)

    def tool(self, name, **arguments):
        response = self.request("tools/call", dict(name=name, arguments=arguments))
        if response.get("isError"):
            raise RuntimeError(response["content"][0]["text"])
        return response

    def frame(self):
        response = self.tool("desktop_observe")
        for item in response["content"]:
            if item["type"] == "image":
                return base64.b64decode(item["data"])
        return None

    def add_step(self):
        self.frame()
        reply = self.tool("desktop_act", action={"click": {
            "target": {"point": {"x": .875, "y": .235}},
            "button": "left", "count": 1}})
        return json.loads(reply["content"][0]["text"])

    def write(self, text):
        for action in [dict(text=text), dict(key=dict(chord=["Enter"]))]:
            self.frame()
            reply = self.tool("desktop_act", action=action)
            print(str(reply["content"][0].get("text"))[:350], file=sys.stderr)
            if json.loads(reply["content"][0]["text"]).get("status") == "reviewing":
                input("Review in the desktop. Press Enter here after review. ")
                return
            time.sleep(.5)

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=5)


if __name__ == "__main__":
    desk = Desk()
    try:
        path = Path(".local/deskdive")
        (path / "before.jpg").write_bytes(desk.frame())
        if len(sys.argv) > 1:
            if sys.argv[1] == "--step":
                print(desk.add_step())
                time.sleep(.5)
            else:
                desk.write(sys.argv[1])
            image = desk.frame()
            if image:
                (path / "after.jpg").write_bytes(image)
    finally:
        desk.close()
