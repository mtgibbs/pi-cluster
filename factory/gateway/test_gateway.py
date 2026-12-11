#!/usr/bin/env python3
"""No-network test of factory/gateway/gateway.py: a fake Fabro, a fake submit.sh, the real
gateway over real HTTP.   python3 factory/gateway/test_gateway.py"""
import hashlib, json, os, pathlib, subprocess, sys, tempfile, threading, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
sys.dont_write_bytecode = True
HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import gateway

RUNS = []; SEEN_AUTH = []
class Fabro(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        SEEN_AUTH.append(self.headers.get("Authorization"))
        if self.path.startswith("/api/v1/runs?"): body = {"data": RUNS}
        elif self.path.endswith("/questions"): body = {"data": [{"text": "Approve the spec?", "options": [{"key": "A"}, {"key": "X"}]}]}
        elif self.path.startswith("/api/v1/runs/"): body = RUNS[0]
        else: self.send_response(404); self.end_headers(); return
        b = json.dumps(body).encode(); self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
fab = HTTPServer(("127.0.0.1", 0), Fabro); threading.Thread(target=fab.serve_forever, daemon=True).start()

tmp = pathlib.Path(tempfile.mkdtemp(prefix="gw-test-"))
fake = tmp / "submit.sh"   # records its argv, prints what the real one prints
fake.write_text('#!/bin/bash\nprintf "%s\\n" "$@" > "$(dirname "$0")/argv"\n[ "${FABRO_DEV_TOKEN:-}" = TESTFABROTOKEN ] || exit 9\necho "run 01ABCDEFGHJKMNPQRSTV (started)"\n')
fake.chmod(0o755)
h = lambda t: hashlib.sha256(t.encode()).hexdigest()
(tmp / "tokens").write_text(f"duet:{h('SUBMITTOK')}:submit\nviewer:{h('READTOK')}:read\n")
env = dict(FABRO_URL=f"http://127.0.0.1:{fab.server_port}", FABRO_DEV_TOKEN="TESTFABROTOKEN",
           GATEWAY_TOKENS_FILE=str(tmp / "tokens"), GATEWAY_SUBMIT=str(fake), GATEWAY_AUDIT_LOG=str(tmp / "audit"))
os.environ.update(env)
gw = gateway.Gateway(dict(os.environ))
srv = gateway.ThreadingHTTPServer(("127.0.0.1", 0), gateway.make_handler(gw)); threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_port}"

def call(method, path, tok=None, body=None):
    req = urllib.request.Request(base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": f"Bearer {tok}"} if tok else {})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read())

ok = bad = 0
def check(name, cond, d=""):
    global ok, bad
    if cond: ok += 1
    else: bad += 1; print("FAIL", name, d)

IDEA = {"idea": "Add a get_flux_helm_values tool to the cluster-ops role, read-only.", "user_said": "factory please"}
check("health open", call("GET", "/v1/health")[0] == 200)
check("no token refused", call("GET", "/v1/status")[0] == 403)
check("bad token refused", call("GET", "/v1/status", "nope")[0] == 403)
check("read token reads", call("GET", "/v1/status", "READTOK")[0] == 200)
check("read token cannot submit", call("POST", "/v1/ideas", "READTOK", IDEA)[0] == 403)
check("no user_said refused", call("POST", "/v1/ideas", "SUBMITTOK", {"idea": IDEA["idea"]})[0] == 400)
check("short idea refused", call("POST", "/v1/ideas", "SUBMITTOK", {"idea": "hi", "user_said": "yes"})[0] == 400)
check("bad spec refused", call("POST", "/v1/ideas", "SUBMITTOK", {**IDEA, "spec": "../x; rm -rf"})[0] == 400)
check("cloud profile refused by default", call("POST", "/v1/ideas", "SUBMITTOK", {**IDEA, "profile": "all-cloud"})[0] == 400)
check("hybrid refused too", call("POST", "/v1/ideas", "SUBMITTOK", {**IDEA, "profile": "hybrid"})[0] == 400)
try:
    gateway.Gateway({**os.environ, "GATEWAY_PROFILES": "hybrid,all-cloud"}); check("env cannot widen profiles", False)
except ValueError:
    check("env cannot widen profiles", True)
check("nothing submitted yet", not (tmp / "argv").exists())
for p in ("/v1/runs/x/approve", "/v1/approve", "/v1/runs/01ABCDEFGHJKMNPQRSTV/answer", "/v1/merge"):
    check("no route " + p, call("POST", p, "SUBMITTOK", {})[0] == 404, p)
code, r = call("POST", "/v1/ideas", "SUBMITTOK", {**IDEA, "spec": "flux-helm-values", "issue": 12})
check("submit accepted", code == 202 and r["run"] == "01ABCDEFGHJKMNPQRSTV", (code, r))
argv = (tmp / "argv").read_text().split("\n")
check("argv is flags then -- then idea", argv[:7] == ["--profile", "all-local", "--spec", "flux-helm-values", "--issue", "12", "--"] and argv[7] == IDEA["idea"], argv)
RUNS[:] = [{"id": "01ABCDEFGHJKMNPQRSTV", "title": "factory: flux-helm-values", "lifecycle": {"status": {"kind": "running"}}},
           {"id": "01OTHER", "title": "not ours", "lifecycle": {"status": {"kind": "running"}}}]
code, r = call("POST", "/v1/ideas", "SUBMITTOK", IDEA)
check("busy -> 409", code == 409 and len(r["active"]) == 1, (code, r))
check("status busy", call("GET", "/v1/status", "READTOK")[1]["busy"] is True)
RUNS[0]["lifecycle"]["status"]["kind"] = "some-new-kind"
check("unknown state counts as busy", call("GET", "/v1/status", "READTOK")[1]["busy"] is True)
RUNS[0]["lifecycle"]["status"]["kind"] = "succeeded"
check("finished -> free", call("GET", "/v1/status", "READTOK")[1]["busy"] is False)
code, r = call("GET", "/v1/runs/01ABCDEFGHJKMNPQRSTV", "READTOK")
check("run detail shows the gate", code == 200 and r["waiting_on_human"][0]["options"] == ["A", "X"], (code, r))
check("only factory runs listed", [x["id"] for x in call("GET", "/v1/runs", "READTOK")[1]["runs"]] == ["01ABCDEFGHJKMNPQRSTV"])
check("fabro token only went to fabro", set(SEEN_AUTH) == {"Bearer TESTFABROTOKEN"})
audit = (tmp / "audit").read_text()
check("audit has user_said, no tokens", "factory please" in audit and "SUBMITTOK" not in audit and "TESTFABROTOKEN" not in audit)
print(f"{ok} passed, {bad} failed"); sys.exit(1 if bad else 0)
