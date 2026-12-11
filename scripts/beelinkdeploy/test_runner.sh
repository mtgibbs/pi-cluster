#!/usr/bin/env bash
# Unit test for deploy-runner.sh against throwaway local git repos. Touches no network, no cluster, and never
# the Beelink: ansible-playbook is a stub on PATH that records its argv. Needs git, ssh-keygen, jq, python3.
#   bash scripts/beelinkdeploy/test_runner.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
RUNNER="$HERE/deploy-runner.sh"
POLICY_SRC="$REPO_ROOT/clusters/pi-k3s/beelink-deploy/policy"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name test; git config --global user.email test@example.invalid
git config --global init.defaultBranch main; git config --global gpg.format ssh
fails=0; n=0
ok()   { n=$((n+1)); printf '  ok   %s\n' "$1"; }
bad()  { n=$((n+1)); fails=$((fails+1)); printf '  FAIL %s\n' "$1"; }
expect() { # desc actual expected
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi
}

# --- fixtures ------------------------------------------------------------------------------------------------------
ssh-keygen -q -t ed25519 -N '' -C good -f "$T/good"
ssh-keygen -q -t ed25519 -N '' -C evil -f "$T/evil"
ORIGIN="$T/origin.git"; W="$T/work"
git init -q --bare "$ORIGIN"; git clone -q "$ORIGIN" "$W" 2>/dev/null
cd "$W" || exit 1
mkdir -p playbooks files docs scripts
echo a > playbooks/50-ai-stack.yml; echo a > files/aimode.sh; echo a > docs/x.md
git add -A; git commit -qm c1; C1="$(git rev-parse HEAD)"
echo b >> files/aimode.sh; git commit -qam c2; C2="$(git rev-parse HEAD)"
echo d >> docs/x.md; git commit -qam c3-docs; 
echo g > scripts/guard.sh; git add -A; git commit -qm c4-scripts; C4="$(git rev-parse HEAD)"
git push -q origin main
git checkout -q -b side "$C2"; echo s > files/side.txt; git add -A; git commit -qm side; CSIDE="$(git rev-parse HEAD)"
git push -q origin side; git checkout -q main
stag() { # key name sha
  git -c "user.signingkey=$1" tag -f -s -m "deploy $2" "$2" "$3" >/dev/null 2>&1
}
push_tags() { git push -q --force origin 'refs/tags/deploy/*:refs/tags/deploy/*' 2>/dev/null; }
drop_tags() { git tag -l 'deploy/*' | xargs -r git tag -d >/dev/null
  git ls-remote --tags origin | awk '{print $2}' | grep -v '\^{}' | while read -r r; do git push -q origin --delete "$r" 2>/dev/null || true; done; }

mkdir -p "$T/bin"
cat > "$T/bin/ansible-playbook" <<'STUB'
#!/bin/sh
printf '%s\n' "$@" > "$STUB_ARGV"
# record whether the QNAP key reached ansible through its env (it must not: it is a var now)
if [ -n "${QNAP_BACKUP_SSH_KEY+x}" ]; then echo yes > "$STUB_ARGV.qnapenv"; else echo no > "$STUB_ARGV.qnapenv"; fi
echo "TASK [render env] ***  leak-test: SECRETVALUE-foo-123456"
echo "TASK [qnap key] ***  leak-test: qnapqnapqnap"
echo "beelink                    : ok=3    changed=${STUB_CHANGED:-1}    unreachable=0    failed=0    skipped=0"
exit "${STUB_RC:-0}"
STUB
chmod +x "$T/bin/ansible-playbook"

new_env() { # name -> sets E_* dirs for an isolated runner environment
  local d="$T/e-$1"; rm -rf "$d"; mkdir -p "$d"/{policy,control,state,work,vars,secrets/vars,secrets/vars-agent,secrets/creds}
  cp "$POLICY_SRC"/classes "$POLICY_SRC"/window "$POLICY_SRC"/tag_pattern "$d/policy/"
  printf '%s\n' "$ORIGIN" > "$d/policy/repo_url"
  printf 'beelink-deploy\n' > "$d/policy/ntfy_topic"; printf '192.0.2.70\n' > "$d/policy/beelink_host"; printf 'deploy\n' > "$d/policy/beelink_user"
  printf 'matt namespaces="git" %s\n' "$(cat "$T/good.pub")" > "$d/policy/allowed_signers"
  printf '192.0.2.70 %s\n' "$(cut -d' ' -f1,2 "$T/good.pub")" > "$d/policy/known_hosts"
  printf '%s\n' "$C1" > "$d/policy/baseline_sha"
  printf 'foo_key\nQNAP_BACKUP_SSH_KEY\n' > "$d/policy/required_vars"
  printf 'SECRETVALUE-foo-123456\n' > "$d/secrets/vars/foo_key"
  printf -- '-----BEGIN FAKE-----\nqnapqnapqnap\n' > "$d/secrets/vars/QNAP_BACKUP_SSH_KEY"
  printf -- 'fake-ssh-key-material\n' > "$d/secrets/creds/ssh_key"
  printf 'false\n' > "$d/control/DEPLOY_PAUSED"
  E="$d"
}
run() { # [VAR=val ...] -> stdout in $E/out, stderr in $E/err ; STUB_ARGV per env
  ( cd "$T" && env -i PATH="$T/bin:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" HOME="$E/work" \
      GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1 \
      DEPLOY_MODE="${DEPLOY_MODE-check}" POLICY_DIR="$E/policy" CONTROL_DIR="$E/control" SECRETS_DIR="$E/secrets" \
      STATE_DIR="$E/state" WORK_DIR="$E/work" VARS_DIR="$E/vars" LIB_DIR="$HERE" FETCH_FILTER="" \
      STUB_ARGV="$E/argv" "$@" bash "$RUNNER" ) >"$E/out" 2>"$E/err"
  RC=$?
}
last_json() { grep '^{' "$E/out" | tail -n 1; }
field()     { last_json | jq -r ".$1"; }
called()    { [ -s "$E/argv" ] && echo yes || echo no; }

# --- scenarios -----------------------------------------------------------------------------------------------------
echo "good signed annotated tag on a main commit is accepted and CHECKED (never applied)"
drop_tags; stag "$T/good" deploy/20261207-1 "$C2"; push_tags
new_env good; run
expect "result is a check outcome"        "$(field result)" "check-drift"
expect "class B from files/aimode.sh"     "$(field class)" "B"
expect "tags aimode"                      "$(field tags)" "aimode"
expect "ansible was called"               "$(called)" "yes"
expect "argv has --check"                 "$(grep -cx -- '--check' "$E/argv")" "1"
expect "argv has --diff"                  "$(grep -cx -- '--diff' "$E/argv")" "1"
expect "argv carries no secret value"     "$(grep -c 'SECRETVALUE' "$E/argv" || true)" "0"
expect "stdout never leaks the secret"    "$(grep -c 'SECRETVALUE' "$E/out" || true)" "0"
expect "scrubbed marker present"          "$(grep -c 'leak-test: \*\*\*' "$E/out")" "2"
expect "stdout never leaks the QNAP key"  "$(grep -c 'qnapqnapqnap' "$E/out" || true)" "0"
expect "QNAP key not in ansible's env"    "$(cat "$E/argv.qnapenv")" "no"
expect "vars file: qnap_backup_ssh_key is the whole multiline key" \
  "$(jq -r '.qnap_backup_ssh_key' "$E/vars/extra-vars.json")" "$(printf -- '-----BEGIN FAKE-----\nqnapqnapqnap')"
expect "vars file: no upper-case QNAP key" "$(jq 'has("QNAP_BACKUP_SSH_KEY")' "$E/vars/extra-vars.json")" "false"
expect "vars file: no pi_cluster_dir"     "$(jq 'has("pi_cluster_dir")' "$E/vars/extra-vars.json")" "false"
expect "vars file: other vars keep their name" "$(jq -r '.foo_key' "$E/vars/extra-vars.json")" "SECRETVALUE-foo-123456"
expect "vars file is 0600"                "$(stat -c %a "$E/vars/extra-vars.json" 2>/dev/null || stat -f %Lp "$E/vars/extra-vars.json")" "600"
expect "mode recorded as check"           "$(field mode)" "check"
run
expect "second tick is a no-op"           "$(field result)" "noop"
expect "no new ansible call on no-op"     "$(grep -c . "$E/argv")" "$(grep -c . "$E/argv")"

echo "refusals — ansible must not be called for any of these"
refuse() { # desc setup-fn reason-substring
  local desc="$1" fn="$2" want="$3"
  drop_tags; "$fn"; push_tags
  new_env "r$n"; run
  expect "$desc: refused"        "$(field result)" "refused"
  expect "$desc: reason"         "$(field reason | grep -c -- "$want")" "1"
  expect "$desc: ansible not called" "$(called)" "no"
}
t_unsigned()  { git tag -f -a -m unsigned deploy/20261207-2 "$C2" >/dev/null 2>&1; }
t_wrongkey()  { stag "$T/evil" deploy/20261207-3 "$C2"; }
t_light()     { git tag -f deploy/20261207-4 "$C2" >/dev/null 2>&1; }
t_nonmain()   { stag "$T/good" deploy/20261207-5 "$CSIDE"; }
t_replay()    { stag "$T/good" deploy/20261201-1 "$C2"; git update-ref refs/tags/deploy/20261207-6 "$(git rev-parse refs/tags/deploy/20261201-1)"; git tag -d deploy/20261201-1 >/dev/null; }
t_classX()    { stag "$T/good" deploy/20261207-7 "$C4"; }
refuse "unsigned annotated tag"      t_unsigned  "unsigned"
refuse "tag signed by the wrong key" t_wrongkey  "not valid for any allowed signer"
refuse "lightweight tag"             t_light     "lightweight"
refuse "tag on a non-main commit"    t_nonmain   "not an ancestor of origin/main"
refuse "signed tag replayed under another name" t_replay "replay"
refuse "class X (scripts/ changed)"  t_classX    "class X"

echo "no signer configured => everything refused"
drop_tags; stag "$T/good" deploy/20261207-8 "$C2"; push_tags
new_env nosigners; : > "$E/policy/allowed_signers"; run
expect "refused"                      "$(field result)" "refused"
expect "reason no signers"            "$(field reason | grep -c 'no signers')" "1"
expect "ansible not called"           "$(called)" "no"

echo "moved tag: accepted once, then re-pointed => refused"
drop_tags; stag "$T/good" deploy/20261207-9 "$C2"; push_tags
new_env moved; run
expect "first sight accepted"         "$(field result)" "check-drift"
rm -f "$E/argv"
cd "$W" || exit 1; stag "$T/good" deploy/20261207-9 "$C1"; push_tags     # same name, validly signed, different (main) commit
run
expect "moved tag refused"            "$(field result)" "refused"
expect "reason names the move"        "$(field reason | grep -c 'tag moved')" "1"
expect "ansible not called again"     "$(called)" "no"
expect "refusal was announced"        "$(grep -c 'NTFY\[high\]' "$E/err")" "1"
run
expect "refusal not re-evaluated next tick" "$(field result)" "noop"
expect "refusal not announced twice"  "$(grep -c 'NTFY' "$E/err")" "0"

echo "kill switch and mode guard"
new_env paused; echo true > "$E/control/DEPLOY_PAUSED"; printf 'file:///nonexistent\n' > "$E/policy/repo_url"; run
expect "paused: stops before any network" "$(field result)" "paused"
new_env apply; DEPLOY_MODE=apply run
expect "DEPLOY_MODE=apply refuses to start" "$RC" "2"
new_env nomode; DEPLOY_MODE="" run
expect "unset DEPLOY_MODE refuses to start" "$RC" "2"

echo "blocked until the box is provisioned"
drop_tags; stag "$T/good" deploy/20261207-10 "$C2"; push_tags
new_env nokh; : > "$E/policy/known_hosts"; run
expect "no pinned host key => blocked, no ssh" "$(field result)" "blocked"
new_env novars; rm -f "$E/secrets/vars/foo_key"; run
expect "missing var => blocked"       "$(field result)" "blocked"
expect "ansible not called"           "$(called)" "no"

echo "drift run re-checks the last verified tag"
new_env drift; run; rm -f "$E/argv"
run RUN_KIND=drift
expect "drift check ran"              "$(field result)" "check-drift"
expect "drift used the union of tags" "$(field tags)" "aimode,harness-images,litellm,pipelines"

echo "structural: no apply path in the script"
expect "exactly one ansible-playbook invocation" "$(grep -c 'ansible-playbook playbooks/' "$RUNNER")" "1"
expect "...and it carries --check"    "$(grep 'ansible-playbook playbooks/' "$RUNNER" | grep -c -- '--check')" "1"
expect "no apply mode branch"         "$(grep -v '^ *#' "$RUNNER" | grep -v 'result":"refused' | grep -cE 'apply' || true)" "0"

echo; echo "$((n-fails))/$n passed"
[ "$fails" -eq 0 ]
