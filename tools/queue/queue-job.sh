#!/usr/bin/env bash
# The "Queue" job of .github/workflows/precompute.yml (QUEUE-PLAN.md), in two phases around the backup upload step:
#   decide  record the finished round (or start the queue), decide with tools/queue/queue.js; for a dispatch: refuse when any other
#           Precompute run is queued or in progress, download the release assets the next round will start from (the backup, by
#           asset id), check that they are this run's published data, and wait until the name URL serves the same bytes.
#   finish  commit the queue file and the stop rule's files to the branch (fast-forward push, never force), then dispatch the next
#           entry, or open an issue when the queue stops, converges or ends.
# Env: REPO, RUN_ID, JOB (the run's job input), QUEUE (queue file), ENTRY (this run's entry id, empty for job queue), BRANCH (the
# run's branch), GH_TOKEN, PUBLISHED (folder with this run's published manifest.json, may be missing), GITHUB_STEP_SUMMARY.
set -euo pipefail
phase="$1"
jq_q() { node -e 'const q=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],q); process.stdout.write(v==null?"":String(v))' "$1" "$2"; }
action() { jq_q decision.json action; }
refuse() { node tools/queue/queue.js refuse "$QUEUE" --decision decision.json --reason "$1"; }

if [ "$phase" = decide ]; then
  tag=$(jq_q "$QUEUE" dataTag); hist=$(jq_q "$QUEUE" history); qbranch=$(jq_q "$QUEUE" branch)
  if [ "$JOB" = queue ]; then
    node tools/queue/queue.js start "$QUEUE" --decision decision.json
  else
    node tools/queue/queue.js after "$QUEUE" --entry "$ENTRY" --run "$RUN_ID" --checks checks/checks.json --decision decision.json
    round=$( [ -f checks/checks.json ] && jq_q checks/checks.json round || true )
    if [ -n "$round" ] && [ -f "checks/stop/stop-r$(printf %02d "$round").json" ]; then
      mkdir -p "$hist"
      cp "checks/stop/stop-r$(printf %02d "$round").json" "$hist/"
      [ -f "checks/stop/totals-r$(printf %02d "$round").json" ] && cp "checks/stop/totals-r$(printf %02d "$round").json" "$hist/"
    fi
  fi
  if [ "$(action)" = dispatch ] && [ "$BRANCH" != "$qbranch" ]; then refuse "the run is on branch $BRANCH, the queue file names $qbranch"; fi
  if [ "$(action)" = dispatch ]; then
    others=$(gh api "repos/$REPO/actions/workflows/precompute.yml/runs?per_page=100" --jq "[.workflow_runs[] | select(.status != \"completed\" and .id != $RUN_ID) | .id] | map(tostring) | join(\",\")")
    if [ -n "$others" ]; then refuse "other Precompute run(s) queued or in progress: $others"; fi
  fi
  mkdir -p backup
  if [ "$(action)" = dispatch ]; then
    if gh release view "$tag" -R "$REPO" --json assets > backup/assets.json 2> backup/view.err; then
      gh release download "$tag" -R "$REPO" -p cfr-data.tar.gz -p manifest.json -D backup --clobber
      node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync("backup/assets.json","utf8")).assets; for (const n of ["cfr-data.tar.gz","manifest.json"]) { const x=a.find((y)=>y.name===n); const s=fs.statSync("backup/"+n).size; if (!x || x.size!==s) { console.error(`backup ${n}: ${s} bytes, release ${x?x.size:"missing"}`); process.exit(1); } console.log(`backup ${n}: ${s} bytes, equal to the release`); }' \
        || refuse "the release backup does not match the release asset sizes"
      if [ "$(action)" = dispatch ] && [ -f "${PUBLISHED:-none}/manifest.json" ] && ! cmp -s backup/manifest.json "$PUBLISHED/manifest.json"; then
        refuse "the release manifest is not the one this run published"
      fi
      if [ "$(action)" = dispatch ]; then
        node tools/queue/wait-served.js --dir backup --tag "$tag" --repo "$REPO" --timeout 1800 --every 30 || refuse "the release name URL still served older data after 30 minutes"
      fi
    else
      echo "no release $tag yet: nothing to back up ($(cat backup/view.err))" | tee backup/NO-RELEASE.txt
    fi
  fi
  echo "decision: $(action): $(jq_q decision.json reason)"
  exit 0
fi

if [ "$phase" = finish ]; then
  git config user.name "github-actions[bot]"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  hist=$(jq_q "$QUEUE" history)
  git add "$QUEUE"; [ -d "$hist" ] && git add "$hist"
  id=$(jq_q decision.json entry); act=$(action)
  msg="chore(queue): ${act} ${id:-start}"
  if ! git diff --cached --quiet; then
    git commit -q -m "${msg:0:50}" -m "Run $RUN_ID: $(jq_q decision.json reason)"
    git fetch -q origin "$BRANCH"
    git rebase -q "origin/$BRANCH"
    git push -q origin "HEAD:refs/heads/$BRANCH"
  fi
  { echo "### Queue"; echo; echo "Decision: $act. $(jq_q decision.json reason)"; echo; } >> "$GITHUB_STEP_SUMMARY"
  if [ "$act" = dispatch ]; then
    args=()
    while IFS= read -r kv; do args+=(-f "$kv"); done < <(node tools/queue/queue.js inputs decision.json)
    gh workflow run precompute.yml -R "$REPO" --ref "$BRANCH" "${args[@]}" -f queue="$QUEUE" -f entry="$id"
    echo "Dispatched $id on $BRANCH: ${args[*]}" | tee -a "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  jq_q decision.json issue.body > issue.md
  title=$(jq_q decision.json issue.title)
  if gh issue create -R "$REPO" --title "$title" --body-file issue.md; then
    echo "Issue opened: $title" >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  echo "Could not open the issue \"$title\" in $REPO (are issues enabled?). The queue has stopped; its state is in $QUEUE." | tee -a "$GITHUB_STEP_SUMMARY"
  exit 1
fi
echo "usage: queue-job.sh decide|finish" >&2
exit 2
