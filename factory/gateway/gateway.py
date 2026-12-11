#!/usr/bin/env python3
"""factory gateway — the narrow door between a harness agent and the factory.

A harness container must not hold the Fabro login token (it is the only Fabro credential:
no users, no roles, it can run any workflow with the fleet's GitHub PAT). This service holds
that token and exposes five things, nothing else:

  GET  /v1/health                no auth
  GET  /v1/status                busy? active run, allowed profiles          scope read
  GET  /v1/runs                  recent `factory:` runs                      scope read
  GET  /v1/runs/<id>             one run + any pending human-gate question   scope read
  POST /v1/ideas                 submit an idea (starts a run)               scope submit

It can NOT: answer a gate (approving the spec is Matt's, in the Fabro UI), stop or delete a
run, set auto_approve, pick a repo or a workflow, merge, deploy, or read any secret.
Submitting is done by factory/submit.sh, the same code a human uses, so auto_approve is
always false and the target is fixed to mtgibbs/pi-cluster-mcp.

Auth: `Authorization: Bearer <token>`. Tokens live in a file (GATEWAY_TOKENS_FILE), one per
line, `name:sha256-hex-of-token:scope` with scope `read` or `submit`; only hashes are stored.
Every call (allowed or refused) is a JSON line on stdout and in GATEWAY_AUDIT_LOG if set.

Env: FABRO_URL, FABRO_DEV_TOKEN (the only place the Fabro token goes), GATEWAY_TOKENS_FILE,
GATEWAY_PORT (default 9120), GATEWAY_PROFILES (may only narrow the built-in all-local ceiling),
GATEWAY_SUBMIT (path to submit.sh, default ../submit.sh), GATEWAY_AUDIT_LOG.
"""
import hashlib, hmac, json, os, pathlib, re, subprocess, sys, threading, time
import urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = pathlib.Path(__file__).resolve().parent
MIN_IDEA, MAX_IDEA = 20, 8000
SPEC_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+){0,5}$")
# A run in one of these is finished. Anything else (including a kind we have never seen)
# counts as active: an unknown state fails closed to "busy", never to "free".
TERMINAL = {"succeeded", "failed", "cancelled", "canceled", "archived", "completed", "removed"}
# Hard ceiling, not configuration: the all-local profile is the only one this gateway will ever
# start (hybrid/cloud profiles spend Matt's Claude quota). GATEWAY_PROFILES can only narrow it.
ALLOWED_PROFILES = ("all-local",)
SUBMIT_LOCK = threading.Lock()   # one submit at a time, so two callers cannot both see "free"


def load_tokens(path):
    out = {}
    for line in pathlib.Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, digest, scope = line.split(":")
        if scope not in ("read", "submit"):
            raise ValueError(f"token {name}: scope must be read or submit")
        out[digest.lower()] = (name, scope)
    return out


def run_status(run):
    return (((run.get("lifecycle") or {}).get("status") or {}).get("kind")
            or (run.get("status") or {}).get("kind") or "unknown")


class Gateway:
    def __init__(self, env):
        self.fabro = env["FABRO_URL"].rstrip("/") + "/api/v1"
        self.ftoken = env["FABRO_DEV_TOKEN"]
        self.tokens = load_tokens(env["GATEWAY_TOKENS_FILE"])
        asked = [p.strip() for p in env.get("GATEWAY_PROFILES", "all-local").split(",") if p.strip()]
        self.profiles = [p for p in asked if p in ALLOWED_PROFILES]
        if not self.profiles:
            raise ValueError("GATEWAY_PROFILES names no allowed profile; the gateway only starts all-local runs")
        self.submit = env.get("GATEWAY_SUBMIT") or str(HERE.parent / "submit.sh")
        self.audit_path = env.get("GATEWAY_AUDIT_LOG")
        self.env = env

    def audit(self, **kv):
        line = json.dumps({"t": int(time.time()), **kv}, sort_keys=True)
        print(line, flush=True)
        if self.audit_path:
            with open(self.audit_path, "a") as f:
                f.write(line + "\n")

    def caller(self, header):
        if not header or not header.startswith("Bearer "):
            return None
        d = hashlib.sha256(header[7:].encode()).hexdigest()
        found = None
        for digest, who in self.tokens.items():          # constant-time over every entry
            if hmac.compare_digest(digest, d):
                found = who
        return found

    def fabro_get(self, path):
        req = urllib.request.Request(self.fabro + path, headers={"Authorization": "Bearer " + self.ftoken})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode() or "{}")

    def factory_runs(self, limit=50):
        data = self.fabro_get(f"/runs?limit={int(limit)}").get("data", [])
        runs = [r for r in data if str(r.get("title", "")).startswith("factory:")]
        return [{"id": r["id"], "title": r.get("title"), "status": run_status(r)} for r in runs]

    def active(self):
        return [r for r in self.factory_runs(200) if r["status"] not in TERMINAL]

    def status(self):
        act = self.active()
        return {"busy": bool(act), "active": act, "profiles": self.profiles,
                "target": "mtgibbs/pi-cluster-mcp",
                "note": "one run at a time; a run holds the slot while it waits at a human gate or for CI"}

    def one(self, rid):
        run = self.fabro_get(f"/runs/{urllib.request.quote(rid, safe='')}")
        try:
            qs = self.fabro_get(f"/runs/{urllib.request.quote(rid, safe='')}/questions").get("data", [])
        except urllib.error.HTTPError:
            qs = []
        return {"id": rid, "title": run.get("title"), "status": run_status(run),
                "url": f"{self.env['FABRO_URL'].rstrip('/')}/runs/{rid}",
                "waiting_on_human": [{"text": q.get("text") or q.get("question") or q.get("title"),
                                      "options": [o.get("label") or o.get("key") for o in q.get("options", [])]}
                                     for q in qs]}

    def submit_idea(self, body, who):
        idea = body.get("idea")
        if not isinstance(idea, str) or not (MIN_IDEA <= len(idea.strip()) <= MAX_IDEA):
            return 400, {"error": f"idea must be {MIN_IDEA}-{MAX_IDEA} characters of text"}
        # The ask-first rule is the caller's, but the gateway refuses a submit that does not
        # carry Matt's answer, and records it. (It cannot verify the answer; see the design doc.)
        said = body.get("user_said")
        if not isinstance(said, str) or len(said.strip()) < 2:
            return 400, {"error": "user_said is required: the user's own words choosing the factory"}
        spec = body.get("spec") or ""
        if spec and not SPEC_RE.match(spec):
            return 400, {"error": "spec must be a kebab-case slug of at most 6 words"}
        profile = body.get("profile") or self.profiles[0]
        if profile not in self.profiles:
            return 400, {"error": f"profile {profile!r} not allowed here; allowed: {self.profiles}"}
        issue = str(body.get("issue") or "")
        if issue and not issue.isdigit():
            return 400, {"error": "issue must be a number"}
        with SUBMIT_LOCK:
            act = self.active()
            if act:
                return 409, {"error": "the factory runs one run at a time and one is active", "active": act}
            cmd = [self.submit, "--profile", profile] + (["--spec", spec] if spec else []) \
                + (["--issue", issue] if issue else []) + ["--", idea.strip()]
            env = {k: v for k, v in os.environ.items()}
            env.update(FABRO_URL=self.env["FABRO_URL"], FABRO_DEV_TOKEN=self.ftoken)
            p = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=300)
        if p.returncode != 0:
            return 502, {"error": "submit failed", "detail": p.stderr.strip()[-400:]}
        m = re.search(r"^run (\S+) ", p.stdout, re.M)
        if not m:
            return 502, {"error": "submit gave no run id", "detail": p.stdout.strip()[-400:]}
        rid = m.group(1)
        self.audit(event="submitted", caller=who, run=rid, profile=profile, user_said=said.strip()[:300])
        return 202, {"run": rid, "url": f"{self.env['FABRO_URL'].rstrip('/')}/runs/{rid}", "profile": profile,
                     "next": "the run stops at approve_spec; Matt answers it in the Fabro UI"}


def make_handler(gw):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, code, obj):
            b = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        def route(self, method):
            path = self.path.split("?")[0].rstrip("/")
            if method == "GET" and path == "/v1/health":
                return self.reply(200, {"ok": True})
            who = gw.caller(self.headers.get("Authorization"))
            if not who:
                gw.audit(event="refused", why="bad or missing token", method=method, path=path)
                return self.reply(403, {"error": "forbidden"})
            name, scope = who
            try:
                if method == "GET" and path == "/v1/status":
                    out = (200, gw.status())
                elif method == "GET" and path == "/v1/runs":
                    out = (200, {"runs": gw.factory_runs()})
                elif method == "GET" and re.fullmatch(r"/v1/runs/[A-Za-z0-9]{10,40}", path):
                    out = (200, gw.one(path.rsplit("/", 1)[1]))
                elif method == "POST" and path == "/v1/ideas":
                    if scope != "submit":
                        gw.audit(event="refused", why="read-only token", caller=name, path=path)
                        return self.reply(403, {"error": "this token may not submit"})
                    n = int(self.headers.get("Content-Length") or 0)
                    if n > 32768:
                        return self.reply(413, {"error": "too large"})
                    try:
                        body = json.loads(self.rfile.read(n) or b"{}")
                    except ValueError:
                        return self.reply(400, {"error": "body must be JSON"})
                    out = gw.submit_idea(body if isinstance(body, dict) else {}, name)
                else:
                    out = (404, {"error": "no such route"})   # nothing else exists: no gate answers, no stop, no merge
            except urllib.error.HTTPError as e:
                out = (502, {"error": f"fabro answered {e.code}"})
            except (urllib.error.URLError, TimeoutError, subprocess.TimeoutExpired) as e:
                out = (502, {"error": f"fabro unreachable: {type(e).__name__}"})
            gw.audit(event="call", caller=name, method=method, path=path, code=out[0])
            self.reply(*out)

        def do_GET(self):
            self.route("GET")

        def do_POST(self):
            self.route("POST")
    return H


def main():
    for k in ("FABRO_URL", "FABRO_DEV_TOKEN", "GATEWAY_TOKENS_FILE"):
        if not os.environ.get(k):
            sys.exit(f"{k} is required")
    gw = Gateway(dict(os.environ))
    port = int(os.environ.get("GATEWAY_PORT", "9120"))
    ThreadingHTTPServer(("0.0.0.0", port), make_handler(gw)).serve_forever()


if __name__ == "__main__":
    main()
