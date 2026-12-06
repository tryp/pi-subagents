#!/usr/bin/env bash
# Real-pi sanity check for async fork-context worktree launches.
#
# Launches a real `pi` process against the DEPLOYED pi-subagents runtime, with
# an isolated session dir and a minimal settings file, and drives one async
# child that forks the parent session into an assigned worktree.
#
# What it proves, end to end:
#   - the child's session header was rebound to the worktree (the fix), so
#     `pwd` inside the child is the worktree, not the parent checkout;
#   - the child could run a tool at all (before the fix every call was blocked
#     by the expected-worktree guard, including contact_supervisor);
#   - a forked launch with a differing cwd and no binding is refused before any
#     child process starts.
#
# Note: `--no-session` is deliberately NOT used. A fork needs a persisted parent
# session, and `--no-session` makes the parent unpersisted, so the fork fails
# with "requires a persisted parent session". The session dir is still
# throwaway.
#
# Usage:  scripts/sanity-async-fork-worktree.sh [--keep]
# Requires: a deployed runtime (`make deploy` in pi-subagents) and an API key
# for the model below. Costs one short model round trip per case.

set -euo pipefail

RUNTIME="${PI_SUBAGENTS_RUNTIME:-$HOME/.pi/agent/local/pi-subagents}"
MODEL="${SANITY_MODEL:-openai-codex/gpt-5.6-luna}"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/pi-async-fork-sanity.XXXXXX")"
KEEP=0
[[ "${1:-}" == "--keep" ]] && KEEP=1

cleanup() {
	if [[ "$KEEP" -eq 1 ]]; then
		echo "kept: $ROOT"
	else
		rm -rf "$ROOT"
	fi
}
trap cleanup EXIT

log() { printf '\n=== %s\n' "$*"; }
fail() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }

[[ -d "$RUNTIME" ]] || fail "no deployed runtime at $RUNTIME (run make deploy in pi-subagents)"
[[ -f "$RUNTIME/.deployed-commit" ]] || fail "$RUNTIME has no .deployed-commit stamp"
log "deployed runtime"
sed -n '1,4p' "$RUNTIME/.deployed-commit"

# --- Fixture: a git repo with one assigned worktree -------------------------
REPO="$ROOT/repo"
WORKTREE="$ROOT/repo/tmp/agent-worktrees/lane-a"
mkdir -p "$REPO/.pi/agents"
git -C "$REPO" init --quiet
git -C "$REPO" config user.email sanity@example.com
git -C "$REPO" config user.name "Async Fork Sanity"
cat > "$REPO/.pi/agents/reporter.md" <<'AGENT'
---
name: reporter
description: Reports its own process cwd, then stops
tools: bash
completionGuard: false
defaultContext: fork
---
Run `pwd` and report the exact output. Then stop.
AGENT
printf 'fixture\n' > "$REPO/tracked.txt"
git -C "$REPO" add -A
git -C "$REPO" commit --quiet -m "sanity fixture"
git -C "$REPO" worktree add --quiet -b lane-a "$WORKTREE"

# Isolate the agent dir so the live package set cannot change what runs, then
# load ONLY the deployed runtime (as a local path, which is how pi resolves
# `local/...` entries) and copy the credentials the model call needs.
AGENT_DIR="$ROOT/agent"
mkdir -p "$AGENT_DIR"
cp ~/.pi/agent/auth.json "$AGENT_DIR/auth.json"
[[ -f ~/.pi/agent/models.json ]] && cp ~/.pi/agent/models.json "$AGENT_DIR/models.json"
cat > "$AGENT_DIR/settings.json" <<JSON
{
  "packages": [],
  "quietStartup": true,
  "subagents": { "watchdog": { "enabled": false } }
}
JSON
SESSIONS="$ROOT/sessions"
mkdir -p "$SESSIONS"

# pi's exit status is not the assertion here: the JSONL stream is. A run that
# hits a provider error still writes the events we inspect, so record the
# status and keep the stream instead of aborting under `set -e`.
# `continue_session` re-enters the same parent session: an async run is found by
# the session that owns it (`status.sessionId`), so a fresh `pi` process cannot
# resume it. Resume by the owning session id, not by `--continue`: the latter
# picks the most recent session in the dir, and the child sessions live there
# too.
run_parent() {
	local prompt="$1" out="$2" continue_session="${3:-0}"
	local session_flag=()
	[[ "$continue_session" == "1" ]] && session_flag=(--session "$PARENT_SESSION_ID")
	(
		cd "$REPO" || exit 1
		PI_CODING_AGENT_DIR="$AGENT_DIR" \
			pi --session-dir "$SESSIONS" --mode json "${session_flag[@]}" \
			--extension "$RUNTIME" --model "$MODEL" -p "$prompt" 2>&1
	) > "$out" || printf '\n[sanity] pi exited %s\n' "$?" >> "$out"
}

# --- Case 1: async fork child in its assigned worktree ----------------------
log "case 1: async fork child bound to its worktree"
OUT1="$ROOT/case1.jsonl"
run_parent "Call the subagent tool exactly once with these arguments and then report its result verbatim:
{\"agent\":\"reporter\",\"task\":\"Report your exact process cwd.\",\"cwd\":\"$WORKTREE\",\"expectedWorktreeRoot\":\"$WORKTREE\",\"async\":true,\"context\":\"fork\"}
Do not do anything else." "$OUT1"

grep -q '"tool_execution_end"' "$OUT1" || { tail -20 "$OUT1"; fail "parent never completed a tool call"; }

# `grep` exits 1 on no match, and under `set -e`/`pipefail` that would abort the
# script silently instead of reaching the diagnostic below.
RUN_ID="$( { grep -o '"asyncId":"[^"]*"' "$OUT1" || true; } | head -1 | cut -d'"' -f4)"
# The parent session id is the run's owner; resume is scoped to it.
PARENT_SESSION_ID="$( { grep -o '"type":"session","version":[0-9]*,"id":"[^"]*"' "$OUT1" || true; } | head -1 | sed 's/.*"id":"//; s/"$//')"
[[ -n "$PARENT_SESSION_ID" ]] || fail "could not read the parent session id from the launch output"
[[ -n "$RUN_ID" ]] || { tail -30 "$OUT1"; fail "no asyncId in the parent output"; }
log "async run $RUN_ID"

RUNDIR="$HOME/tmp/pi-subagents-uid-$(id -u)/async-subagent-runs/$RUN_ID"
[[ -d "$RUNDIR" ]] || RUNDIR="$(ls -d "$HOME"/tmp/pi-subagents-*/async-subagent-runs/"$RUN_ID" 2>/dev/null | head -1)"
[[ -n "$RUNDIR" && -d "$RUNDIR" ]] || fail "async run directory not found for $RUN_ID"

# Wait for the run to settle rather than sleeping a fixed time.
for _ in $(seq 1 120); do
	state="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("state",""))' "$RUNDIR/status.json" 2>/dev/null || true)"
	case "$state" in complete|failed|stopped) break ;; esac
	sleep 1
done
log "run state: $state"
[[ "$state" == "complete" ]] || { python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(json.dumps(d.get("steps",[]),indent=1)[:3000])' "$RUNDIR/status.json"; fail "run did not complete"; }

SESSION_FILE="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("sessionFile",""))' "$RUNDIR/status.json")"
[[ -f "$SESSION_FILE" ]] || fail "child session file missing: $SESSION_FILE"

HEADER_CWD="$(python3 - "$SESSION_FILE" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    print(json.loads(handle.readline())["cwd"])
PY
)"
log "child header cwd: $HEADER_CWD"
[[ "$(cd "$HEADER_CWD" && pwd -P)" == "$(cd "$WORKTREE" && pwd -P)" ]] || fail "child header cwd is not the assigned worktree"

BLOCKED="$(grep -c 'does not match assigned worktree root' "$SESSION_FILE" || true)"
log "guard-blocked calls in the child session: $BLOCKED"
[[ "$BLOCKED" == "0" ]] || fail "the child was blocked by the worktree guard"

# The child must have actually run a tool and seen the worktree.
grep -q "$WORKTREE" "$SESSION_FILE" || fail "child never reported its worktree path"
log "PASS case 1"

# --- Case 2: unbound fork in another cwd is refused before spawning ---------
log "case 2: unbound fork launch is refused"
OUT2="$ROOT/case2.jsonl"
run_parent "Call the subagent tool exactly once with these arguments and then report its result verbatim:
{\"agent\":\"reporter\",\"task\":\"Report your exact process cwd.\",\"cwd\":\"$WORKTREE\",\"async\":true,\"context\":\"fork\"}
Do not do anything else." "$OUT2"

# Assert on the parsed tool result, not on the raw JSONL line: the message is
# JSON-escaped there, so a `grep` for the quoted remedy would miss it.
python3 - "$OUT2" <<'PY' || { grep -o 'Fork context[^"]*' "$OUT2" | head -2; fail "the launch was not refused with the expected message"; }
import json, sys
text = []
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        entry = json.loads(line)
    except json.JSONDecodeError:
        continue
    if entry.get("type") != "tool_execution_end":
        continue
    result = entry.get("result") or {}
    text.append("".join(block.get("text", "") for block in (result.get("content") or []) if isinstance(block, dict)))
joined = "\n".join(text)
assert "Fork context cannot launch with cwd" in joined, joined[:400]
assert 'Pass context: "fresh"' in joined, joined[:400]
assert "set expectedWorktreeRoot to this cwd" in joined, joined[:400]
PY
# A refusal is only a fix if it happens before the child exists.
RUN2="$( { grep -o '"asyncId":"[^"]*"' "$OUT2" || true; } | head -1 | cut -d'"' -f4)"
if [[ -n "$RUN2" ]]; then
	RUNDIR2="$(ls -d "$HOME"/tmp/pi-subagents-*/async-subagent-runs/"$RUN2" 2>/dev/null | head -1)"
	[[ -z "$RUNDIR2" ]] || fail "a refused launch still created an async run directory: $RUNDIR2"
fi
log "PASS case 2"

# --- Case 3: resuming that run is not refused -------------------------------
# The first review of this fix found that revive could not see the worktree
# binding, so a resume of a bound fork was refused with a message telling the
# caller to use context: "fresh" for a child that already had a root.
log "case 3: a bound fork resumes without being refused"
OUT3="$ROOT/case3.jsonl"
run_parent "Call the subagent tool exactly once and then report its result verbatim:
{\"action\":\"resume\",\"id\":\"$RUN_ID\",\"message\":\"Report your exact process cwd again.\"}
Do not do anything else." "$OUT3" 1

python3 - "$OUT3" <<'PY' || { grep -o 'Fork context[^"]*' "$OUT3" | head -2; fail "the resume was refused or never reached the tool"; }
import json, sys
text = []
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        entry = json.loads(line)
    except json.JSONDecodeError:
        continue
    if entry.get("type") != "tool_execution_end":
        continue
    result = entry.get("result") or {}
    text.append("".join(block.get("text", "") for block in (result.get("content") or []) if isinstance(block, dict)))
joined = "\n".join(text)
assert "Fork context cannot launch" not in joined, joined[:400]
assert "Revived async subagent" in joined, joined[:400]
PY
log "PASS case 3"

log "all cases passed against $RUNTIME"
