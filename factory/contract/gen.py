#!/usr/bin/env python3
"""gen.py — the factory's published contract (docs/adr/010-factory-extraction.md, seam 1).

  python3 factory/contract/gen.py            # regenerate the generated files
  python3 factory/contract/gen.py --check    # exit 1 if anything drifted or the golden is invalid

Everything outside the factory that depends on it (pi-cluster's n8n workflows, Fabro's model and
environment config) reads THIS directory, never factory internals, so the factory can move to its own
repo and be pinned by version. Generated from the factory's sources — never hand-edit:

  VERSION              the intake image version this contract ships with (factory/intake/VERSION)
  targets.json         every target: name, repo, workflow, origins, accepts, intake_profile
  request.schema.json  the intake request envelope, from factory/intake/render.py's own limits
  models.json          every model alias any profile uses + the Fabro environment each workflow needs

Hand-written, checked here: golden/*.json — an input to one of pi-cluster's n8n factory nodes and the
exact intake envelope that node must build from it (agent-plan: Factory Requests; human-request: the
factory-request webhook). --check proves the intake accepts every envelope.
"""
import glob, json, os, pathlib, subprocess, sys, tempfile, tomllib

HERE = pathlib.Path(__file__).resolve().parent
FACTORY = HERE.parent
sys.path.insert(0, str(FACTORY / "intake"))
import render  # noqa: E402

ROLES = ("writer", "spec_intent", "spec_judge", "builder", "conf_intent", "conf_judge")


def _toml(p):
    with open(p, "rb") as fh:
        return tomllib.load(fh)


def targets():
    out = []
    for p in sorted(glob.glob(str(FACTORY / "targets" / "*.toml"))):
        t = _toml(p)
        out.append({"name": pathlib.Path(p).stem, "repo": t["repo"], "workflow": t["workflow"],
                    "origins": t.get("origins", ["human"]), "accepts": t.get("accepts", []),
                    "intake_profile": t.get("intake_profile", "all-local")})
    return out


def models(tgts):
    m = _toml(FACTORY / "models.toml")
    aliases = sorted({p[r] for p in m["profiles"].values() for r in ROLES if r in p})
    unknown = [a for a in aliases if a not in m.get("models", {})]
    if unknown:
        raise SystemExit(f"models.toml profiles use aliases with no [models.<alias>] entry: {unknown}")
    envs = {}
    for t in tgts:
        wt = FACTORY / t["workflow"] / "workflow.toml"
        envs[t["workflow"]] = _toml(wt)["run"]["environment"]["id"]
    return {"aliases": aliases, "environments": dict(sorted(envs.items()))}


def schema():
    s = {"type": "string"}
    text = lambda cap: {**s, "maxLength": cap, "x-maxBytes": cap}
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "factory intake request (v1)",
        "description": "Authoritative check is factory/intake/render.py validate(); this mirrors it.",
        "type": "object", "additionalProperties": False,
        "required": ["v", "target", "source", "dedupe_key", "title", "problem"],
        "properties": {
            "v": {"const": 1},
            "target": {**s, "pattern": render.TARGET_RE.pattern},
            "source": {"type": "object", "additionalProperties": False, "required": ["kind"], "properties": {
                "kind": {"enum": ["agent", "human"]},
                "agent": {**s, "pattern": render.AGENT_RE.pattern},
                "run_id": {**s, "maxLength": 64, "pattern": "^[A-Za-z0-9_-]+$"},
                "ref": {**s, "pattern": render.REF_RE.pattern}}},
            "dedupe_key": {**s, "pattern": render.KEY_RE.pattern},
            "title": {**s, "maxLength": 200},
            "severity": {"enum": list(render.SEVERITIES)},
            "problem": {"type": "object", "additionalProperties": False, "required": ["found"],
                        "properties": {k: text(cap) for k, cap in render.MAX_FIELD.items()}}}}


def generated():
    tg = targets()
    return {"VERSION": (FACTORY / "intake" / "VERSION").read_text().strip() + "\n",
            "targets.json": json.dumps(tg, indent=2) + "\n",
            "models.json": json.dumps(models(tg), indent=2) + "\n",
            "request.schema.json": json.dumps(schema(), indent=2) + "\n"}


def check_golden(errors):
    files = sorted((HERE / "golden").glob("*.json"))
    if not files:
        errors.append("no golden/*.json examples")
    for f in files:
        check_one(json.loads(f.read_text())["envelope"], f.name, errors)


def check_one(env, name, errors):
    try:
        req = render.validate(env)
    except render.RequestError as e:
        errors.append(f"{name}: envelope rejected by the intake: {e}")
        return
    names = {t["name"]: t for t in targets()}
    if req["target"] not in names:
        errors.append(f"{name}: unknown target {req['target']!r}")
    elif req["origin"] not in names[req["target"]]["origins"]:
        errors.append(f"{name}: origin {req['origin']!r} may not hand {req['target']} work")
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
        json.dump(env, fh)
    try:
        p = subprocess.run([sys.executable, str(FACTORY / "intake" / "service.py"), "dry-run", fh.name],
                           capture_output=True, text=True)
    finally:
        os.unlink(fh.name)
    if p.returncode != 0 or "no run created" not in p.stdout:
        errors.append(f"{name}: fails the intake dry run: {(p.stderr or p.stdout)[-300:]}")


def main(argv):
    gen = generated()
    if "--check" not in argv:
        for name, body in gen.items():
            (HERE / name).write_text(body)
        print("wrote", ", ".join(gen))
        return 0
    errors = [f"{n} is stale — run: python3 factory/contract/gen.py"
              for n, body in gen.items() if not (HERE / n).exists() or (HERE / n).read_text() != body]
    check_golden(errors)
    for e in errors:
        print("FAIL", e)
    print("contract ok" if not errors else f"{len(errors)} problem(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
