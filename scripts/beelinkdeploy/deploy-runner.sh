#!/usr/bin/env bash
# deploy-runner.sh — the Beelink deploy runner, PHASE 0: verify a signed deploy/* tag, then
# `ansible-playbook --check --diff`. There is NO apply path in this file: the one ansible-playbook
# invocation (run_check) hard-codes --check, DEPLOY_MODE must be "check" or the script refuses to start,
# and test_runner.sh greps for both. Design: mtgibbs/beelink-ansible docs/design/deploy-runner.md §4.1, §4.6.
#
# Trust anchor: an annotated, SSH-signed tag deploy/* verified by `git verify-tag` against allowed_signers
# from the pi-cluster policy ConfigMap. Never a branch tip, never GitHub's idea of "merged".
#
# Contract with the pod (all paths overridable for the unit test):
#   POLICY_DIR   /policy    ConfigMap: allowed_signers, known_hosts, classes, window, repo_url, ...
#   CONTROL_DIR  /control   ConfigMap: DEPLOY_PAUSED
#   SECRETS_DIR  /secrets   vars/ vars-agent/ (one file per ansible var), creds/ (ssh_key github_token ntfy_password)
#   STATE_DIR    /state     PVC: state.json, lock
#   WORK_DIR     /work      emptyDir (the repo checkout); VARS_DIR=/vars is a medium:Memory emptyDir
#   RUN_KIND     tags | drift   (tags: process new deploy/* tags; drift: re-check the last verified tag)
#
# Secrets are read from files, passed to ansible through a 0600 vars file, and scrubbed from all output.
# This script must never be run with -x, and must never echo a secret.
# jq filters use $vars inside single quotes on purpose
# shellcheck disable=SC2016
set -euo pipefail
umask 077

POLICY_DIR="${POLICY_DIR:-/policy}"
CONTROL_DIR="${CONTROL_DIR:-/control}"
SECRETS_DIR="${SECRETS_DIR:-/secrets}"
STATE_DIR="${STATE_DIR:-/state}"
WORK_DIR="${WORK_DIR:-/work}"
VARS_DIR="${VARS_DIR:-/vars}"
RUN_KIND="${RUN_KIND:-tags}"
LIB_DIR="${LIB_DIR:-/usr/local/lib/beelink-deploy}"
# partial clone keeps the fetch small; the unit test's local origin does not serve filters, so it blanks this
FETCH_FILTER="${FETCH_FILTER---filter=blob:none}"
REFUSE_RENOTIFY_SECS="${REFUSE_RENOTIFY_SECS:-21600}"

# --- phase-0 guard: apply is impossible, not merely disabled ---------------------------------------
MODE="${DEPLOY_MODE:-}"
[ "$MODE" = "check" ] || { printf '{"result":"refused","reason":"DEPLOY_MODE must be check (phase 0 has no apply path), got %s"}\n' "${MODE:-unset}"; exit 2; }

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STATE_FILE="$STATE_DIR/state.json"
REPO="$WORK_DIR/repo"

# --- small helpers -----------------------------------------------------------------------------------
now() { date +%s; }
iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# policy value: first non-comment, non-empty line of a policy file ("" if the file is absent)
pol() {
  local f="$POLICY_DIR/$1"
  [ -f "$f" ] || { printf ''; return 0; }
  grep -vE '^[[:space:]]*(#|$)' "$f" | head -n 1 || true
}
# in-cluster ntfy; unit tests have no ntfy_url in their policy dir => notifications go to stderr only
NTFY_URL="${NTFY_URL:-$(pol ntfy_url)}"
has_signers() { [ -f "$POLICY_DIR/allowed_signers" ] && grep -qvE '^[[:space:]]*(#|$)' "$POLICY_DIR/allowed_signers"; }
has_known_hosts() { [ -f "$POLICY_DIR/known_hosts" ] && grep -qvE '^[[:space:]]*(#|$)' "$POLICY_DIR/known_hosts"; }

state_init() {
  mkdir -p "$STATE_DIR"
  [ -s "$STATE_FILE" ] || printf '{"applied_sha":"","checked_sha":"","checked_tag":"","seen":{},"refused":{},"notified":{}}\n' > "$STATE_FILE"
}
sget() { jq -r "$@" "$STATE_FILE"; }
# usage: supd FILTER [--arg k v ...]; atomic replace
supd() {
  local filter="$1"; shift
  jq "$@" "$filter" "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
}

# one JSON audit record per tag-or-run to stdout (Loki scrapes the pod log). Values only via --arg: no
# diff content, no secrets, ever.
AUDIT_EXTRA='{}'
audit() { # result reason tag object sha class tags
  jq -nc --arg ts "$(iso)" --arg run "$RUN_ID" --arg kind "$RUN_KIND" --arg mode "$MODE" \
    --arg result "$1" --arg reason "${2:-}" --arg tag "${3:-}" --arg object "${4:-}" --arg sha "${5:-}" \
    --arg class "${6:-}" --arg tags "${7:-}" --arg win "$(in_window)" --argjson extra "$AUDIT_EXTRA" \
    '{ts:$ts,run_id:$run,kind:$kind,mode:$mode,result:$result,reason:$reason,tag:$tag,tag_object:$object,
      sha:$sha,class:$class,tags:$tags,in_window:($win=="yes")} + $extra'
  AUDIT_EXTRA='{}'
}

in_window() {
  local w zone range s e cur
  w="$(pol window)"; [ -n "$w" ] || { echo no; return 0; }
  range="${w%% *}"; zone="${w#* }"; s="${range%-*}"; e="${range#*-}"
  cur="$(TZ="$zone" date +%H:%M 2>/dev/null)" || { echo no; return 0; }
  if [[ "$s" < "$e" ]]; then
    { [[ "$cur" > "$s" || "$cur" == "$s" ]] && [[ "$cur" < "$e" ]]; } && echo yes || echo no
  else
    { [[ "$cur" > "$s" || "$cur" == "$s" || "$cur" < "$e" ]]; } && echo yes || echo no
  fi
}

# ntfy. Credentials go through a curl config file, never argv. Failure to notify never fails the run.
notify() { # priority title message
  local prio="$1" title="$2" msg="$3" topic url pw cfg
  topic="$(pol ntfy_topic)"
  if [ -z "$NTFY_URL" ] || [ -z "$topic" ]; then
    printf 'NTFY[%s] %s: %s\n' "$prio" "$title" "$msg" >&2; return 0
  fi
  url="$NTFY_URL/$topic"
  cfg="$VARS_DIR/curl.cfg"; mkdir -p "$VARS_DIR"
  pw=""; [ -f "$SECRETS_DIR/creds/ntfy_password" ] && pw="$(cat "$SECRETS_DIR/creds/ntfy_password")"
  : > "$cfg"
  if [ -n "$pw" ]; then
    pw="${pw//\\/\\\\}"; pw="${pw//\"/\\\"}"
    printf 'user = "family:%s"\n' "$pw" > "$cfg"
  fi
  curl -sS --max-time 10 -K "$cfg" -H "Title: $title" -H "Priority: $prio" -H "Tags: beelink-deploy" \
    -d "$msg" "$url" >/dev/null 2>&1 || printf 'ntfy publish failed (non-fatal)\n' >&2
  rm -f "$cfg"
}
# notify at most once per key per interval (a refused tag would otherwise page every 5 minutes)
notify_once() { # key priority title message
  local key="$1" last
  last="$(sget --arg k "$key" '.notified[$k] // 0')"
  if [ $(( $(now) - last )) -ge "$REFUSE_RENOTIFY_SECS" ]; then
    notify "$2" "$3" "$4"
    supd '.notified[$k]=($t|tonumber)' --arg k "$key" --arg t "$(now)"
  fi
}

# --- tag verification: THE trust decision -------------------------------------------------------------
# Echoes nothing; returns 0 and sets V_SHA/V_OBJECT, or returns 1 and sets V_REASON.
V_REASON=""; V_SHA=""; V_OBJECT=""
verify_tag() { # tag-name  (repo at $REPO has refs/tags/<name> and refs/remotes/origin/main)
  local name="$1" type hdr out
  V_REASON=""; V_SHA=""; V_OBJECT=""
  [[ "$name" =~ ^deploy/[A-Za-z0-9._-]+$ ]] || { V_REASON="tag name not deploy/[A-Za-z0-9._-]+"; return 1; }
  V_OBJECT="$(git -C "$REPO" rev-parse --verify -q "refs/tags/$name" 2>/dev/null)" || { V_REASON="tag not fetched"; return 1; }
  type="$(git -C "$REPO" cat-file -t "$V_OBJECT")"
  [ "$type" = "tag" ] || { V_REASON="lightweight tag (not annotated)"; return 1; }
  # the signed payload carries its own name; a signed tag object re-pushed under another name is a replay
  hdr="$(git -C "$REPO" cat-file tag "$V_OBJECT" | sed -n 's/^tag //p' | head -n 1)"
  [ "$hdr" = "$name" ] || { V_REASON="tag object is named '$hdr', not '$name' (replay)"; return 1; }
  has_signers || { V_REASON="no signers configured (allowed_signers has no key)"; return 1; }
  if ! out="$(git -C "$REPO" -c gpg.format=ssh -c "gpg.ssh.allowedSignersFile=$POLICY_DIR/allowed_signers" \
        verify-tag "refs/tags/$name" 2>&1)"; then
    case "$out" in
      *"no signature"*|*"cannot verify"*) V_REASON="unsigned tag" ;;
      *) V_REASON="signature not valid for any allowed signer" ;;
    esac
    return 1
  fi
  V_SHA="$(git -C "$REPO" rev-parse --verify -q "refs/tags/$name^{commit}")" || { V_REASON="tag does not peel to a commit"; return 1; }
  git -C "$REPO" merge-base --is-ancestor "$V_SHA" refs/remotes/origin/main 2>/dev/null \
    || { V_REASON="tagged commit is not an ancestor of origin/main"; return 1; }
  local prev
  prev="$(sget --arg t "$name" '.seen[$t].sha // ""')"
  if [ -n "$prev" ] && [ "$prev" != "$V_SHA" ]; then
    V_REASON="tag moved: recorded ${prev:0:12}, now ${V_SHA:0:12}"; return 1
  fi
  return 0
}

# --- class + tags from the diff (policy/classes) --------------------------------------------------------
C_CLASS=""; C_TAGS=""
rank() { case "$1" in A) echo 1;; B) echo 2;; C) echo 3;; D) echo 4;; X) echo 5;; *) echo 4;; esac; }
all_tags() { # union of every tag in the policy, for class D
  grep -vE '^[[:space:]]*(#|$)' "$POLICY_DIR/classes" | awk '{print $3}' | tr ',' '\n' | grep -v -e '^-$' -e '^$' | sort -u | paste -sd, - || true
}
classify() { # base sha  (base may be empty)
  local base="$1" sha="$2" best=1 f c re tg matched cls tags=""
  C_CLASS=""; C_TAGS=""
  if [ -z "$base" ] || ! git -C "$REPO" cat-file -e "$base^{commit}" 2>/dev/null; then
    C_CLASS="D"; C_TAGS="$(all_tags)"; return 0   # no known base: nothing to diff, treat as unmappable
  fi
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    matched=0
    while read -r cls re tg; do
      [[ "$cls" =~ ^[ABCDX]$ ]] || continue
      if [[ "$f" =~ $re ]]; then
        matched=1; c="$(rank "$cls")"; [ "$c" -gt "$best" ] && best="$c"
        [ "$tg" = "-" ] || tags="$tags,$tg"
        break
      fi
    done < <(grep -vE '^[[:space:]]*(#|$)' "$POLICY_DIR/classes")
    if [ "$matched" = 0 ]; then best=$(( best < 4 ? 4 : best )); tags="$tags,$(all_tags)"; fi
  done < <(git -C "$REPO" diff --name-only "$base" "$sha")
  case "$best" in 1) C_CLASS=A;; 2) C_CLASS=B;; 3) C_CLASS=C;; 4) C_CLASS=D;; *) C_CLASS=X;; esac
  C_TAGS="$(printf '%s' "$tags" | tr ',' '\n' | grep -vE '^$' | sort -u | paste -sd, - || true)"
  # a class D whose only tag source was playbooks/50-ai-stack.yml (tag "-") still needs something to check
  if [ "$C_CLASS" = "D" ] && [ -z "$C_TAGS" ]; then C_TAGS="$(all_tags)"; fi
}

# --- secrets -> vars file (values never in argv) ----------------------------------------------------------
VARS_FILE=""
missing_vars() {
  local v f
  while read -r v; do
    [ -n "$v" ] || continue
    f=""
    for d in vars vars-agent; do [ -s "$SECRETS_DIR/$d/$v" ] && f="$SECRETS_DIR/$d/$v"; done
    [ -n "$f" ] || printf '%s ' "$v"
  done < <(grep -vE '^[[:space:]]*(#|$)' "$POLICY_DIR/required_vars")
}
build_vars() {
  local v f d
  mkdir -p "$VARS_DIR"; VARS_FILE="$VARS_DIR/extra-vars.json"
  printf '{}' > "$VARS_FILE"
  while read -r v; do
    [ -n "$v" ] || continue
    [ "$v" = "QNAP_BACKUP_SSH_KEY" ] && continue          # multiline; goes in the child's env, see qnap_env
    f=""; for d in vars vars-agent; do [ -s "$SECRETS_DIR/$d/$v" ] && f="$SECRETS_DIR/$d/$v"; done
    jq -c --arg k "$v" --rawfile val "$f" '. + {($k): ($val|rtrimstr("\n"))}' "$VARS_FILE" > "$VARS_FILE.tmp" && mv "$VARS_FILE.tmp" "$VARS_FILE"
  done < <(grep -vE '^[[:space:]]*(#|$)' "$POLICY_DIR/required_vars")
  # playbook default points at a sibling pi-cluster checkout; only an untagged-run task reads it
  jq -c '. + {pi_cluster_dir:"/nonexistent"}' "$VARS_FILE" > "$VARS_FILE.tmp" && mv "$VARS_FILE.tmp" "$VARS_FILE"
}

# --- the ONE ansible invocation: --check --diff, always ---------------------------------------------------
CHECK_RC=0; CHECK_LOG=""
run_check() { # sha tags(comma)
  local sha="$1" tags="$2" host user key kh qnap=""
  host="$(pol beelink_host)"; user="$(pol beelink_user)"
  key="$WORK_DIR/id_deploy"; kh="$WORK_DIR/known_hosts"
  install -m 0600 "$SECRETS_DIR/creds/ssh_key" "$key"
  grep -vE '^[[:space:]]*(#|$)' "$POLICY_DIR/known_hosts" > "$kh"
  [ -s "$SECRETS_DIR/vars/QNAP_BACKUP_SSH_KEY" ] && qnap="$(cat "$SECRETS_DIR/vars/QNAP_BACKUP_SSH_KEY")"
  git -C "$REPO" checkout -q --detach "$sha"
  [ "$(git -C "$REPO" rev-parse HEAD)" = "$sha" ] || { CHECK_RC=99; return 0; }
  CHECK_LOG="$WORK_DIR/check.log"
  local -a argv=(ansible-playbook playbooks/50-ai-stack.yml --check --diff
    --extra-vars "@$VARS_FILE"
    -e "ansible_host=$host" -e "ansible_user=$user"
    -e "ansible_ssh_private_key_file=$key"
    -e "ansible_ssh_common_args=-o UserKnownHostsFile=$kh -o StrictHostKeyChecking=yes -o BatchMode=yes"
    --tags "$tags")
  # structural guarantee: --check is in argv or we do not run
  case " ${argv[*]} " in *" --check "*) ;; *) CHECK_RC=98; return 0 ;; esac
  set +e
  ( cd "$REPO" && QNAP_BACKUP_SSH_KEY="$qnap" ANSIBLE_NOCOLOR=1 ANSIBLE_HOME="$WORK_DIR/.ansible" \
      ANSIBLE_LOCAL_TEMP="$WORK_DIR/.ansible/tmp" ANSIBLE_SSH_CONTROL_PATH_DIR="$WORK_DIR/cp" \
      ANSIBLE_HOST_KEY_CHECKING=True ANSIBLE_COLLECTIONS_PATH="${ANSIBLE_COLLECTIONS_PATH:-/opt/ansible/collections}" \
      ANSIBLE_RETRY_FILES_ENABLED=False "${argv[@]}" ) > "$CHECK_LOG" 2>&1
  CHECK_RC=$?
  set -e
}

# scrub every known secret value (and each line of multiline ones) out of a log, then cap it
scrub_log() { # file -> stdout
  python3 -I "$LIB_DIR/scrub.py" "$SECRETS_DIR" < "$1" | tail -n 300
}

# process one verified tag end to end -----------------------------------------------------------------
process_ok_tag() { # name object sha
  local name="$1" object="$2" sha="$3" base miss recap changed failed unreach result prio
  base="$(sget '.applied_sha')"
  [ -n "$base" ] || base="$(pol baseline_sha)"
  [ -n "$base" ] || base="$(sget '.checked_sha')"
  if [ "$RUN_KIND" = "drift" ]; then C_CLASS="drift"; C_TAGS="$(all_tags)"   # re-check what was last verified, whatever the diff
  else classify "$base" "$sha"; fi
  AUDIT_EXTRA="$(jq -nc --arg base "$base" '{diff_base:$base}')"
  case "$C_CLASS" in
    X)
      audit refused "class X (guardrail files changed): deploy from the laptop" "$name" "$object" "$sha" X "$C_TAGS"
      notify_once "X:$name@$object" high "Beelink deploy refused: $name" "Class X change (.github/deploy/scripts/requirements). Laptop deploy required."
      supd '.refused[$k]=($t|tonumber)' --arg k "$name@$object" --arg t "$(now)"; return 0 ;;
    A)
      audit noop "class A: cannot change the box" "$name" "$object" "$sha" A ""
      supd '.seen[$t]={object:$o,sha:$s}|.checked_sha=$s|.checked_tag=$t' --arg t "$name" --arg o "$object" --arg s "$sha"
      notify low "Beelink deploy $name: no-op" "Class A (docs/specs only) at ${sha:0:12}. Nothing to check."
      return 0 ;;
  esac
  miss="$(missing_vars)"
  if [ -n "$miss" ]; then
    audit blocked "missing secrets: $miss" "$name" "$object" "$sha" "$C_CLASS" "$C_TAGS"
    notify_once "blocked:vars" high "Beelink deploy blocked" "Missing vars: $miss"; return 0
  fi
  [ -s "$SECRETS_DIR/creds/ssh_key" ] || { audit blocked "deploy ssh key not provisioned" "$name" "$object" "$sha" "$C_CLASS" "$C_TAGS"; notify_once "blocked:ssh" high "Beelink deploy blocked" "beelink-deploy-ssh item missing"; return 0; }
  has_known_hosts || { audit blocked "known_hosts not pinned in policy" "$name" "$object" "$sha" "$C_CLASS" "$C_TAGS"; notify_once "blocked:kh" high "Beelink deploy blocked" "Pin the Beelink host key in policy/known_hosts"; return 0; }
  build_vars
  run_check "$sha" "$C_TAGS"
  recap=""; changed=0; failed=0; unreach=0
  if [ -s "$CHECK_LOG" ]; then
    recap="$(grep -E '^[^ ]+ +: ok=' "$CHECK_LOG" | head -n 1 || true)"
    changed="$(sed -n 's/.* changed=\([0-9]*\).*/\1/p' <<<"$recap")"; changed="${changed:-0}"
    failed="$(sed -n 's/.* failed=\([0-9]*\).*/\1/p' <<<"$recap")"; failed="${failed:-0}"
    unreach="$(sed -n 's/.* unreachable=\([0-9]*\).*/\1/p' <<<"$recap")"; unreach="${unreach:-0}"
  fi
  if [ "$CHECK_RC" -ne 0 ]; then
    result=error; prio=high
    [ "$unreach" -gt 0 ] && result=unreachable
  elif [ "$changed" -gt 0 ]; then result=drift; prio=default
  else result=clean; prio=low; fi
  AUDIT_EXTRA="$(jq -nc --arg base "$base" --argjson rc "$CHECK_RC" --argjson ch "$changed" --argjson fl "$failed" \
    '{diff_base:$base,ansible_rc:$rc,changed:$ch,failed:$fl}')"
  scrub_log "$CHECK_LOG" | sed 's/^/ansible| /'
  audit "check-$result" "" "$name" "$object" "$sha" "$C_CLASS" "$C_TAGS"
  notify "$prio" "Beelink --check $name: $result" "class $C_CLASS tags [$C_TAGS] at ${sha:0:12}: changed=$changed failed=$failed rc=$CHECK_RC (check only, nothing applied)"
  if [ "$CHECK_RC" -eq 0 ] || [ "$result" = "drift" ]; then
    supd '.seen[$t]={object:$o,sha:$s}|.checked_sha=$s|.checked_tag=$t' --arg t "$name" --arg o "$object" --arg s "$sha"
  fi
}

# --- main ---------------------------------------------------------------------------------------------------
main() {
  state_init
  exec 9>"$STATE_DIR/lock"
  # flock is in the image (util-linux); a dev box without it just runs unlocked
  if command -v flock >/dev/null 2>&1; then flock -n 9 || { audit skipped "another run holds the lock"; return 0; }; fi

  if [ "$(tr -d '[:space:]' < "$CONTROL_DIR/DEPLOY_PAUSED" 2>/dev/null || true)" = "true" ]; then
    audit paused "DEPLOY_PAUSED=true"; return 0
  fi

  local url pattern
  url="$(pol repo_url)"; pattern="$(pol tag_pattern)"
  [ -n "$url" ] && [ -n "$pattern" ] || { audit blocked "repo_url/tag_pattern missing from policy"; return 0; }
  export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
  if [ -s "$SECRETS_DIR/creds/github_token" ]; then export GIT_ASKPASS="$LIB_DIR/askpass.sh" BEELINK_DEPLOY_TOKEN_FILE="$SECRETS_DIR/creds/github_token"; fi

  local -a todo=()   # "name object" pairs to process
  if [ "$RUN_KIND" = "drift" ]; then
    local ct; ct="$(sget '.checked_tag')"
    [ -n "$ct" ] || { audit noop "drift: no verified tag recorded yet"; return 0; }
    todo+=("$ct $(sget --arg t "$ct" '.seen[$t].object')")
  else
    local ls name obj
    ls="$(git ls-remote --tags "$url" "refs/tags/$pattern" 2>/dev/null)" || { audit error "ls-remote failed"; notify_once "lsremote" default "Beelink deploy: cannot reach GitHub" "git ls-remote failed"; return 0; }
    while read -r obj ref; do
      [ -n "${ref:-}" ] || continue
      case "$ref" in *'^{}') continue ;; esac
      name="${ref#refs/tags/}"
      [ "$(sget --arg t "$name" '.seen[$t].object // ""')" = "$obj" ] && continue   # unchanged since accepted
      [ "$(sget --arg k "$name@$obj" '.refused[$k] // 0')" != "0" ] && continue     # already refused + reported
      todo+=("$name $obj")
    done <<<"$ls"
    if [ "${#todo[@]}" -eq 0 ]; then audit noop "no new deploy tags"; return 0; fi
  fi

  rm -rf "$REPO"; mkdir -p "$REPO"
  git -C "$REPO" init -q
  git -C "$REPO" remote add origin "$url"
  # shellcheck disable=SC2086  # FETCH_FILTER is a flag or empty
  git -C "$REPO" fetch -q --no-tags $FETCH_FILTER origin \
    "+refs/heads/main:refs/remotes/origin/main" "+refs/tags/$pattern:refs/tags/$pattern" \
    || { audit error "fetch failed"; notify_once "fetch" default "Beelink deploy: fetch failed" "git fetch of main+tags failed"; return 0; }

  local item name obj newest="" newest_obj="" newest_sha=""
  for item in "${todo[@]}"; do
    name="${item%% *}"; obj="${item#* }"
    if verify_tag "$name"; then
      # only the newest accepted tag gets a --check; earlier ones are recorded as superseded
      if [ -n "$newest" ]; then
        audit superseded "newer verified tag $name" "$newest" "$newest_obj" "$newest_sha"
        supd '.seen[$t]={object:$o,sha:$s}' --arg t "$newest" --arg o "$newest_obj" --arg s "$newest_sha"
      fi
      newest="$name"; newest_obj="$V_OBJECT"; newest_sha="$V_SHA"
    else
      local reason="$V_REASON" robj="${V_OBJECT:-$obj}"
      audit refused "$reason" "$name" "$robj" "$V_SHA"
      notify_once "refused:$name@$robj" high "Beelink deploy REFUSED: $name" "$reason"
      supd '.refused[$k]=($t|tonumber)' --arg k "$name@$robj" --arg t "$(now)"
    fi
  done
  [ -z "$newest" ] || process_ok_tag "$newest" "$newest_obj" "$newest_sha"
}

# `source deploy-runner.sh` (test hook) defines functions without running
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
