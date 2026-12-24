# Agent guidance

## AI status

The server's [AI strategy status](../../../heroes-of-crypto-server/docs/ai_strategy_status.md) is the only place that
names the current default profile (v62 on December 25, 2026). New experiments compare against that default; frozen
studies keep their registered comparator. Registered results, including failed gates, are never waived, re-run or
relabelled. Labels for screens and confirmations must be new: grep `docs/` here and the server's `docs/` before naming
one. Each adoption and closed study recorded here up to profile v40, with the owner's words and every failed gate, is in
[AI profile history](docs/ai_profile_history.md); the adoption docs in `docs/` hold the evidence.

## v0.9 and the A19 neural correction removed — owner, November 26, 2026

Owner decision: "yeah lets do it so it is all clean", and "Remove it" for the neural correction's one live use (the
browser sandbox). The v0.9 AI (`src/simulation/v0_9` training, teacher, qualification, fusion, scale checkpoints,
v0.9 seats, `src/ai/versions/v0_9*.ts`, the v0.9 strategy registration), the A19 neural primary-tie correction
(`a19_neural*.ts`, its observation/inference/correction modules and weights, `SEARCH_A19_NEURAL_TIES`, the
`neuralCorrection` option) and the meta profiles `v09-native` / `v09-draft-a19-work` are gone. Bot seats (deep fit)
and Premium never ran the correction and are decision-identical; the sandbox and offline stock-driver play (e.g. the
`a19-work` meta profile, whose earlier outputs used the correction) now take the native choice. This is a removal,
not a strength claim. The locked doctrine draft stays, byte for byte: model and evidence in
`src/ai/setup/doctrine_draft/doctrine_draft_v3_20261104/`, the model code in `src/ai/setup/doctrine_draft/`, the
checkpoint loader, research choices and doctrine population in `src/simulation/doctrine_draft/`. Three re-export
files remain at `src/simulation/v0_9/` only because sealed research helpers pin their own source hashes. The
adoption history in `docs/ai_profile_history.md` that mentions v0.9 or the neural pair is historical.

## Pre-fight goals — owner, November 21, 2026

Before changing anything a default AI seat does before the fight, read the server's
[AI pre-fight goals and scorecard](../../../heroes-of-crypto-server/docs/ai_prefight_scorecard.md). That covers the
doctrine, draft, bans, Tier-1/Tier-2 artifacts, upgrades and placement or splits. The owner wants each doctrine
drawn a third of the time and its information used. Synergies should be planned, and counters and map-suited units
picked. Artifacts and upgrades should be chosen for the army's strategy, and units placed well. Every such change
names the goals it advances and reports the scorecard metric before and after.

## Formatting and test workers

Linting, formatting and type checking are built into Bun 1.5: there is no ESLint, Prettier or `tsc` step. The lint
rules live in `bunfig.toml`. For the files you changed, run `bun lint --no-script --fix <paths>`, then
`bun fmt --no-script <paths>` (add `--check` for a read-only check). `--no-script` skips the package script of the
same name, which covers the whole source. Keep the required `bun run lint` and `bun run typecheck` checks.
The `typescript` package is still installed for one offline tool, `src/simulation/a19_decision_audit.ts`.

The pre-commit hook runs both tools on the staged version of each file. It never writes a file that also has unstaged
changes: it names the file and stops the commit. Fix and stage that file yourself, and ignore the `git stash` advice in
Bun's message, because stashing is not allowed in the shared tree.

Set `HOC_TEST_WORKERS=2` when a shared workstation is busy. The test runner caps this override at the
available cores and the existing local/CI limits, and rejects invalid counts. It also applies to tests
started by `bun run check`; the default remains up to 12 local workers and 2 CI workers.

## Focused verification before the final gate

Use focused tests while editing, then one full gate for the finalized source. The client root's
`bun run check` already runs this package's full suite; do not launch a duplicate common suite beside
it. Re-run a passed gate when source, dependencies or relevant configuration change, not just because
another message arrived. Retain isolated workers and the required lint/typecheck checks.

The ranged-corner placement regression now shares one four-arm, two-seat opening across placement,
opening legality and summary assertions. Its measured serial time fell from 14.3 to 5.5 seconds by
removing duplicated setup and reducing the placement smoke check from twenty rounds to one. Keep actual
search-activity assertions so a zero-action fixture cannot pass. Full combat rejection/fallback and
observer-parity tests remain separate; the deadline fixture also proves actual fallbacks occurred.

## Locked doctrine draft

The user activated the improved model as the default draft for v0.9 seats on 2026-11-05; since the v0.9 seat's
retirement it is the default v0.8 seats' draft (the server's `createV09RankedDraftPolicy`). The immutable
`doctrine-draft-v3-20261104` checkpoint, weights, seed registration, evaluation evidence and decision
regressions live in `src/ai/setup/doctrine_draft/doctrine_draft_v3_20261104/` (moved from `src/simulation/v0_9/`
on 2026-11-26, bytes unchanged). Use `lockedDoctrineDraftModel()` from
`src/simulation/doctrine_draft/doctrine_draft_checkpoint.ts` to load it.
Use `createLockedDoctrineDraftResearchChoices()` from that module to reproduce its draft behavior;
create one instance per draft seat/game and retain it through collision retries.
Its initial development gain was 2.28 match-score percentage points over the original policy
(95% interval +1.20 to +3.38). Fresh, prospectively registered overall confirmation passed at
**+3.34 points (+2.20 to +4.49)**, with positive intervals for both five- and six-point doctrines.
The separate `overall_confirmation_20261105.json` fixture preserves that result, independent
verification and all 1,080 paired board scores; `lockedDoctrineDraftOverallConfirmation()` validates
and loads it. Keep V3 as a required comparison for further draft iterations; create a new checkpoint
rather than overwriting or refitting it. The V4 continuation failed to improve over V3 and is not promoted.

At activation the server's v0.9 ranked profile bound `selectV09DoctrineDraftChoice()` from
`src/ai/setup/doctrine_draft_policy.ts` to the fixed `ranked-unit-strength-a19-side-v4-w16-r4` candidate policy.
Its native v0.9 profile was separately qualified on 1,512 fresh boards / 18,144 battles: **+1.76
match-score points (+0.91 to +2.62)** overall, +2.78 for five points and +2.50 for six points;
seven-point decisions reproduce the original policy. The secondary information ablation measured
**+0.347 points (+0.025 to +0.694)** pooled. Individual doctrine information intervals cross zero.
`native_qualification_20261105.json` preserves both comparisons and every paired board delta;
`lockedDoctrineDraftNativeQualification()` validates it. The registered runner was
`src/simulation/v0_9/doctrine_draft_native.ts` (removed 2026-11-26); its source commit and seed banks are recorded in
`docs/evidence/v0_9_native_draft_registration_20261105.json`. Exclude these banks from future work too.

The server persists each seat's consumed override atomically with an accepted bundle, creature pick,
or collision reveal. Reuse that persisted state after retries/restarts. Refresh the pick between
sequential bundle decisions so the next seat can use the first bundle only through its legal projection.
Keep the 5/6/7 budget and visibility rules. This activation does not change `DEFAULT_AI_VERSION` or
the native combat artifact. The original model's `productionPromotion: false` is historical fit
metadata and must not be rewritten to express the separate runtime activation.

The draft default is not a newly qualified combat model. Its original additional
early-information gain was +0.42 points (0.00 to +0.84), so the original scouting-specific gate failed
and its confirmation bank stays closed. Preserve that distinction in reports. The user's request
explicitly authorizes these small versioned checkpoint fixtures; ordinary run output remains ignored.
See `docs/v0_9_doctrine_training.md` for the protocol, results and continuation requirements.
The separate prospective overall-strength confirmation is registered in
`docs/evidence/v0_9_locked_draft_overall_confirmation_20261105.json`. It compares the fixed V3
checkpoint with the original policy on V4's fresh development bank; it does not reopen or alter
the old failed scouting-specific experiment. The fresh overall result does not establish an incremental
scouting benefit on A19. Preserve both historical conclusions alongside the separate native qualification.
V4's complete seed registration is saved in `docs/evidence/v0_9_doctrine_draft_v4_registration_20261105.json`;
exclude every bank, including its unopened confirmation bank, from future campaigns.
The earlier target was ranked A19 (`a19-neural-r2-placement-v2`). The new native qualification uses
`artifact-fit-v6:v07-nonfight-4eda84635fe7`, native v0.9 combat without search, and live sequential
bundle commitments. Another profile still needs its own evaluation. New candidates must improve
over this locked default on fresh boards; never overwrite its weights or change failed studies retroactively.

## Parallel agents / mainline workflow

Multiple agents run on this repo **at the same time**. Rules:

- **Always work on `main` (the shared working tree). Do NOT create git worktrees or branches.**
- **Never use `git stash`** (push/pop/apply) — it sweeps a peer's in-flight edits into your stash and
  restores a tree that never existed. To inspect pre-change behavior, read the committed version with
  `git show HEAD:<file>` instead of touching the working tree.
- **Never revert or discard files you didn't author** — no `git checkout -- <file>`, `git restore`,
  `git reset --hard`, or overwriting a peer's edits to "clean up" the tree.
- **`bun run build:proto` is destructive in a shared tree.** It runs `bun add -d protoc-gen-ts` (touching
  `package.json`/`bun.lock`) and `scripts/protoc_generate.sh`, which deletes `src/generated` before regenerating
  it from `protobuf/v1` (it fetches the `protoc-gen-js` binary itself if missing). Run it only when no peer has
  uncommitted generated files, then review the whole diff. Never `git checkout` generated files to "restore"
  them (that reverts peers' uncommitted work).
- Each agent **owns and is responsible for driving/fixing its own changes** — the build may briefly be red or
  the working tree may churn because another agent is mid-edit; that agent will fix it.
- Stage and commit **only your own files** (`git add <paths>`, never `git add -A`); re-`git fetch` right before
  pushing. Expect your commit to land alongside others'. Verify with `bun test` (transpiles independently of a
  peer's in-progress tsc errors) rather than blocking on a shared `tsc`.

## Sync with the remote before pushing, opening a PR, or deploying

Before you push, before you open **or update** a PR, and before **any** deploy, bring the branch you are
standing on up to date with its remote:

```bash
git fetch <remote>                       # check `git remote -v`; normally origin
git -c rebase.autoStash=false pull --rebase -X ours <remote> <branch> # the branch you are ON, not always main
```

Peers push continuously, so "it was current when I started" is never true by the time you finish.

**Remote changes take precedence in conflicting hunks.** During a rebase, `ours` is the upstream-based
history and `theirs` is the local commit being replayed, so use `--rebase -X ours`. For an ordinary merge
of the remote branch, the corresponding option is `-X theirs`. Preserve nonconflicting local work; never
replace whole files with `git checkout --ours/--theirs`, or use the whole-tree `-s ours` strategy. Resolve
any remaining conflicts per hunk with the remote intent taking precedence, then verify both the remote
change and unrelated local changes survived. Never stash a peer's edits to make the pull succeed.

**Deployment must enforce freshness across common, client, and server.** Sync before validation and
building. Record the branches and commits being built; fetch those same remote branches again immediately
before each upload. If a checkout, upstream, or remote commit changed, stop and rebuild from newly synced
checkouts. Never rebase after a build and upload the older output. Deploy only clean, published commits
through the guarded client/server deploy commands; manual rsync must not bypass them.

**This package is consumed by pinned commit.** After pushing here, the client's submodule pointer and the
server's `package.json` + `bun.lock` pins must be advanced to match, or those repos keep building against
the old engine while their code expects the new one. Re-check all three pins after every rebase or merge,
including the actual common checkout: the client's `ignore = all` submodule setting hides pin drift from
normal `git status`. Commit the server manifest and regenerated lockfile together, reinstall its dependency,
then rerun the affected checks before deploying.
