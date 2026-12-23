#!/usr/bin/env python3
"""
Static validation of the GitHub Actions workflows (no network, needs PyYAML).

    python3 scripts/release/validate-workflows.py [--dir .github/workflows] [--json]

Checks (errors fail the run, warnings are printed):
  * YAML parses; `name`, `on`, `jobs` exist; every job has `runs-on` or `uses`
  * every `needs:` entry exists; the job graph has no cycles
  * `needs.<job>...` expressions only name jobs listed in that job's own `needs`
    (GitHub only exposes DIRECT needs to a job), and `needs.<job>.outputs.<x>` names a declared output
  * `steps.<id>...` expressions refer to a step id declared earlier in the same job
  * step ids are unique inside a job; `${{` / `}}` are balanced
  * `uses:` is pinned to a ref (`@v4`, a sha, or a local path that exists)
  * local reusable workflows exist, declare `workflow_call`, and only receive declared inputs;
    required inputs are provided
  * local composite actions exist
  * permissions are declared (workflow or job level); `pull_request_target` is rejected
  * release/deploy workflows declare `concurrency`
  * no credential-looking literals (private keys, tokens, webhook URLs)
It cannot prove that a workflow RUNS correctly: only GitHub Actions can.
"""
import json
import os
import re
import sys

try:
    import yaml
except ImportError:  # pragma: no cover
    print("PyYAML is required: pip install pyyaml", file=sys.stderr)
    sys.exit(2)

EXPR = re.compile(r"\$\{\{(.*?)\}\}", re.S)
NEEDS_REF = re.compile(r"\bneeds\.([A-Za-z0-9_-]+)(?:\.(outputs|result)(?:\.([A-Za-z0-9_-]+))?)?")
STEPS_REF = re.compile(r"\bsteps\.([A-Za-z0-9_-]+)")
SECRET_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}\b"),
    re.compile(r"https://(?:discord(?:app)?\.com/api/webhooks/\d+/[\w-]{20,}|hooks\.slack\.com/services/T\w+/B\w+/\w+)"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
]


def unbalanced_expressions(text):
    """True when some `${{` has no later `}}` (shell `${A:-${B}}` also contains `}}`, so count openers, not closers)."""
    pos = 0
    while True:
        i = text.find("${{", pos)
        if i < 0:
            return False
        j = text.find("}}", i + 3)
        if j < 0:
            return True
        pos = j + 2


def load(path):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    return text, yaml.safe_load(text)


def triggers(doc):
    # PyYAML (YAML 1.1) turns the key `on` into boolean True.
    on = doc.get("on", doc.get(True))
    if isinstance(on, str):
        return {on: None}
    if isinstance(on, list):
        return {k: None for k in on}
    return on or {}


def strings(node):
    """Every string value in a nested structure."""
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for k, v in node.items():
            if isinstance(k, str):
                yield k
            yield from strings(v)
    elif isinstance(node, list):
        for v in node:
            yield from strings(v)


def exprs(node):
    for s in strings(node):
        for m in EXPR.finditer(s):
            yield m.group(1)
    # `if:` may omit ${{ }}
    return


def check_workflow(path, name, text, doc, all_docs, root):
    errors, warnings = [], []
    err = lambda m: errors.append(f"{name}: {m}")
    warn = lambda m: warnings.append(f"{name}: {m}")

    if not isinstance(doc, dict):
        return [f"{name}: not a YAML mapping"], []
    for key in ("name", "jobs"):
        if key not in doc:
            err(f"missing top-level `{key}`")
    trig = triggers(doc)
    if not trig:
        err("missing `on`")
    if "pull_request_target" in trig:
        err("`pull_request_target` is not allowed (runs untrusted code with secrets)")
    if unbalanced_expressions(text):
        err("a `${{` expression is never closed by `}}`")

    jobs = doc.get("jobs") or {}
    wf_perms = "permissions" in doc

    for pat in SECRET_PATTERNS:
        if pat.search(text):
            err(f"contains a credential-looking value ({pat.pattern[:30]}…); use repository secrets")

    # ---- job graph
    graph = {}
    for jid, job in jobs.items():
        if not isinstance(job, dict):
            err(f"job {jid} is not a mapping")
            continue
        needs = job.get("needs", [])
        needs = [needs] if isinstance(needs, str) else list(needs or [])
        graph[jid] = needs
        for n in needs:
            if n not in jobs:
                err(f"job `{jid}` needs unknown job `{n}`")
        if "runs-on" not in job and "uses" not in job:
            err(f"job `{jid}` has neither `runs-on` nor `uses`")
        if not wf_perms and "permissions" not in job:
            warn(f"job `{jid}` has no permissions (workflow default token scope applies)")

    # cycle detection
    state = {}

    def visit(j, chain):
        if state.get(j) == 1:
            err("dependency cycle: " + " -> ".join(chain + [j]))
            return
        if state.get(j) == 2 or j not in graph:
            return
        state[j] = 1
        for n in graph[j]:
            visit(n, chain + [j])
        state[j] = 2

    for j in graph:
        visit(j, [])

    # ---- per-job expression and step checks
    for jid, job in jobs.items():
        if not isinstance(job, dict):
            continue
        direct = set(graph.get(jid, []))

        # `needs.X` anywhere in the job
        for e in exprs(job):
            for m in NEEDS_REF.finditer(e):
                ref, kind, out = m.group(1), m.group(2), m.group(3)
                if ref not in direct:
                    err(f"job `{jid}` uses `needs.{ref}` but does not list `{ref}` in its own `needs` (only direct needs are visible)")
                elif kind == "outputs" and out:
                    declared = (jobs.get(ref) or {}).get("outputs") or {}
                    if out not in declared and "uses" not in (jobs.get(ref) or {}):
                        err(f"job `{jid}` reads `needs.{ref}.outputs.{out}` but job `{ref}` declares no such output")
        # `if:` without braces
        cond = job.get("if")
        if isinstance(cond, str) and "${{" not in cond:
            for m in NEEDS_REF.finditer(cond):
                ref, kind, out = m.group(1), m.group(2), m.group(3)
                if ref not in direct:
                    err(f"job `{jid}` `if:` uses `needs.{ref}` but does not list it in `needs`")
                elif kind == "outputs" and out:
                    declared = (jobs.get(ref) or {}).get("outputs") or {}
                    if out not in declared and "uses" not in (jobs.get(ref) or {}):
                        err(f"job `{jid}` `if:` reads `needs.{ref}.outputs.{out}` but it is not declared")

        # job.outputs may only reference steps of this job
        steps = job.get("steps") or []
        ids = [s.get("id") for s in steps if isinstance(s, dict) and s.get("id")]
        if len(ids) != len(set(ids)):
            err(f"job `{jid}` has duplicate step ids")
        for oname, oval in (job.get("outputs") or {}).items():
            for e in strings(oval):
                for m in STEPS_REF.finditer(e):
                    if m.group(1) not in ids:
                        err(f"job `{jid}` output `{oname}` references unknown step `{m.group(1)}`")

        seen = set()
        for idx, step in enumerate(steps):
            if not isinstance(step, dict):
                err(f"job `{jid}` step {idx} is not a mapping")
                continue
            for e in list(exprs(step)) + ([step["if"]] if isinstance(step.get("if"), str) else []):
                for m in STEPS_REF.finditer(e):
                    if m.group(1) not in seen and m.group(1) != step.get("id"):
                        err(f"job `{jid}` step {idx + 1} uses `steps.{m.group(1)}` before it is defined")
            if step.get("id"):
                seen.add(step["id"])
            if "uses" not in step and "run" not in step:
                err(f"job `{jid}` step {idx + 1} has neither `uses` nor `run`")
            use = step.get("uses")
            if use:
                check_uses(use, f"job `{jid}` step {idx + 1}", err, root, step.get("with"))

        if "uses" in job:
            check_uses(job["uses"], f"job `{jid}`", err, root, job.get("with"), reusable=True, secrets=job.get("secrets"))

    # ---- release / deploy workflows must serialise
    lname = (doc.get("name") or "").lower()
    if any(w in name.lower() or w in lname for w in ("release", "update", "rollback", "deploy")):
        if "concurrency" not in doc and not any(isinstance(j, dict) and "concurrency" in j for j in jobs.values()):
            err("release/deploy workflow declares no `concurrency`")

    return errors, warnings


def check_uses(use, where, err, root, with_=None, reusable=False, secrets=None):
    if use.startswith("./"):
        target = os.path.join(root, use[2:])
        if reusable:
            wf = target
            if not os.path.isfile(wf):
                err(f"{where}: local reusable workflow {use} not found")
                return
            _, d = load(wf)
            on = triggers(d)
            if "workflow_call" not in on:
                err(f"{where}: {use} does not declare `on: workflow_call`")
                return
            declared = ((on.get("workflow_call") or {}).get("inputs")) or {}
            for k in (with_ or {}):
                if k not in declared:
                    err(f"{where}: passes input `{k}` that {use} does not declare")
            for k, spec in declared.items():
                if isinstance(spec, dict) and spec.get("required") and k not in (with_ or {}):
                    err(f"{where}: required input `{k}` of {use} is not provided")
        else:
            action_dir = target.rstrip("/")
            if not (os.path.isfile(os.path.join(action_dir, "action.yml")) or os.path.isfile(os.path.join(action_dir, "action.yaml"))):
                err(f"{where}: local action {use} has no action.yml")
        return
    if "@" not in use:
        err(f"{where}: `uses: {use}` is not pinned to a version")


def main():
    args = sys.argv[1:]
    wf_dir = ".github/workflows"
    if "--dir" in args:
        wf_dir = args[args.index("--dir") + 1]
    root = os.path.dirname(os.path.dirname(os.path.abspath(wf_dir))) if wf_dir.endswith("workflows") else "."
    root = os.path.abspath(os.path.join(wf_dir, "..", ".."))
    files = sorted(f for f in os.listdir(wf_dir) if f.endswith((".yml", ".yaml")))
    all_errors, all_warnings, parsed = [], [], {}
    for f in files:
        try:
            text, doc = load(os.path.join(wf_dir, f))
        except yaml.YAMLError as e:
            all_errors.append(f"{f}: invalid YAML: {str(e).splitlines()[0]}")
            continue
        parsed[f] = doc
        errs, warns = check_workflow(os.path.join(wf_dir, f), f, text, doc, parsed, root)
        all_errors += errs
        all_warnings += warns
    # composite actions: syntax only
    actions_dir = os.path.join(root, ".github", "actions")
    if os.path.isdir(actions_dir):
        for d in sorted(os.listdir(actions_dir)):
            p = os.path.join(actions_dir, d, "action.yml")
            if not os.path.isfile(p):
                all_errors.append(f"actions/{d}: missing action.yml")
                continue
            try:
                text, doc = load(p)
            except yaml.YAMLError as e:
                all_errors.append(f"actions/{d}/action.yml: invalid YAML: {str(e).splitlines()[0]}")
                continue
            runs = (doc or {}).get("runs") or {}
            if runs.get("using") != "composite":
                all_errors.append(f"actions/{d}: expected `runs.using: composite`")
            for i, s in enumerate(runs.get("steps") or []):
                if "run" in s and "shell" not in s:
                    all_errors.append(f"actions/{d}: step {i + 1} uses `run` without `shell` (required in composite actions)")
            for pat in SECRET_PATTERNS:
                if pat.search(text):
                    all_errors.append(f"actions/{d}: contains a credential-looking value")
    if "--json" in args:
        print(json.dumps({"errors": all_errors, "warnings": all_warnings, "files": files}, indent=2))
    else:
        for w in all_warnings:
            print(f"warning: {w}")
        for e in all_errors:
            print(f"ERROR: {e}")
        print(f"Checked {len(files)} workflow file(s): {len(all_errors)} error(s), {len(all_warnings)} warning(s).")
    sys.exit(1 if all_errors else 0)


if __name__ == "__main__":
    main()
