---
name: randl-tracking
description: Log training runs to a randl server with the W&B SDK and record what was learned from them through randl's tools API and CLI - lineage blocks, run journals, verdicts, studies (multi-arm investigations with a baseline, outcome and decision), knowledge claims and their supersession, project areas, the stopped state, the best recipe, evidence runs and history corrections - and read runs back to query and compare them. Use when training code should log to randl, or when asked to open, judge or conclude a study, record or supersede a claim, note, stop-mark, cite or look up randl runs.
---

# Tracking runs and the ledger in randl

randl is a self-hosted server the stock `wandb` SDK logs to. Everything beyond logging goes
through tools: `POST /api/tools/<name>` with JSON, or the `randl` CLI that wraps them. Full
contracts: [tool reference](../../../docs/reference/tools.md),
[ledger guide](../../../docs/guides/ledger.md), [lineage block](../../../docs/reference/lineage-block.md).

> **Finding the docs.** Links here are relative to the randl repository, where this skill lives
> in `.claude/skills/randl-tracking/`. If the skill was loaded through a symlink (for example from
> `~/.claude/skills/randl-tracking`), a link may not resolve: resolve the symlink to the checkout with
> `readlink -f ~/.claude/skills/randl-tracking/SKILL.md`, then read `docs/` at the root of that
> checkout (`git -C "$(dirname "$(readlink -f ~/.claude/skills/randl-tracking/SKILL.md)")" rev-parse --show-toplevel`).

## 0. Connect

```sh
export RANDL_URL=http://127.0.0.1:8742          # the server; ask if unknown
export RANDL_API_KEY=…                          # only if the server has a key
alias randl="node /path/to/randl/backend/dist/cli.js"
randl status
```

Every command prints JSON; errors go to stderr with a non-zero exit. Pass `--by NAME` on every
change so the audit log says who made it.

## 1. Log a run from training code

```sh
export WANDB_BASE_URL="$RANDL_URL"
export WANDB_API_KEY="${RANDL_API_KEY:-0000000000000000000000000000000000000000}"
```

Log where the run came from when it starts (all fields optional):

```python
run = wandb.init(project="navigation", entity="team", config=cfg)
run.config.update({"lineage": {
    "parent": {"run_id": "wide02", "update": 10000},   # or None for a cold start
    "relation": "initialize_from",                     # or resume, extend
    "change": "Hidden layer widened from 512 to 1024 units",
    "hypothesis": "The gain from width has not saturated",
    "plan": "v5",                                       # the plan this run carries out, if any
    "study": "width",                                   # the study it is an arm of, if any
    "compute": {"host": "gpu-a", "gpu_count": 2, "segments": [
        {"from_update": 10000, "to_update": None, "host": "gpu-a", "gpu_count": 2, "gpu_ids": [0, 1]}]},
}})
```

Log a progress field (such as `update`) in every history record; journals, claims and
comparisons refer to it.

Data that a panel extension should display with a logged image or video (per-frame telemetry,
for example) goes in a companion file beside the media file, `<media path stem>.randl.json`,
saved with `run.save(path, base_path=run.dir, policy="now")`; it names the extension and the
data format, and carries no styling. See
[W&B compatibility](../../../docs/reference/wandb-compatibility.md#companion-data).

## 2. Read back

```sh
randl runs --project team/navigation | jq '.[] | {id, display_name, state}'
randl runs show --id team/navigation/wide02
randl tool metrics_list --json '{"runs": ["team/navigation/wide02"]}'
randl tool runs_config_diff --json '{"from": "team/navigation/base01", "to": "team/navigation/wide02"}'
randl tool runs_compare --json '{"baseline": "team/navigation/wide02", "runs": ["team/navigation/lr03"], "metric": "eval/return", "x": "update"}'
randl tool project_lineage --json '{"id": "team/navigation"}'
```

Run IDs are `entity/project/<SDK run id>`; the display name is `display_name`. States:
`running`, `finished`, `failed`, `crashed`, `killed` (stopped on purpose).

## 3. Record what happened

| Record             | Command                                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Journal entry      | `randl journal add --run RUN --update 8000 --text "…" --key KEY --by me`                                                                  |
| Verdict and result | `randl runs update-meta --id RUN --add-tags verdict:adopted --remove-tags verdict:running --merge '{"lineage": {"result": "…"}}' --by me` |
| Stopped on purpose | `randl runs set-state --id RUN --state stopped --reason "…" --by me` (after it ends)                                                      |
| Best recipe        | `randl recipe set --project P --run RUN --reason "…" --by me`                                                                             |

For example:

```sh
randl journal add --run team/navigation/wide02 --update 8000 --text "Return jumped after the entropy bonus decayed." --by me
randl runs set-state --id team/navigation/lr03 --state stopped --reason "Return fell behind v2 after update 12000" --by me
randl recipe set --project team/navigation --run team/navigation/wide02 --reason "Best return at equal compute" --by me
```

Rules:

- **IDs are yours.** Studies, claims, journal keys, evidence and plans use caller-chosen IDs;
  repeating a request reports `unchanged`. Use stable IDs so reruns are safe.
- **Dry-run** ledger writes with `--dry-run` (tools: `"dryRun": true`) when unsure.
- **Stopping.** `RUN_STATE_RUNNING` means the run has not ended; stop it with
  `randl runs stop --ids RUN` and mark it after. A mark survives later finish reports; a resumed
  run that logs new history clears it.
- **Edit metadata after runs end.** A running SDK re-sends its config and replaces keys set with
  `update-meta`.

## 4. Studies, claims and areas

A **study** is one investigation: hypothesis, baseline run, arms, then an outcome. A **claim**
is what a project established or ruled out, citing runs. Both are filed under the project's
**areas**. Details: [ledger guide](../../../docs/guides/ledger.md#studies).

1. **Areas** (once per project): `randl areas set --project P --areas 'Model,Exploration' --by me`.
   `--rename old=new` renames one everywhere; removing one still in use is refused (`AREA_IN_USE`).
2. **Open a study** with its baseline and up to four metrics; `--status active` once arms run
   (new studies start in `backlog`).
3. **Queue its arms** as plans with `"study": "ID"` (see the randl-planning skill), or have
   runs log `lineage.study`.
4. **Attach** runs that did not log it, such as diagnostics or runs started earlier.
5. **Judge** each arm with a verdict tag (section 3). `needs_verdict` in `randl studies list`
   flags active studies with nothing running or queued; `randl studies get` gives each arm's
   change, result, parent, config changes and deltas against the baseline at the same progress.
   Keep `--summary` (the current takeaway) up to date, and add report charts with
   `randl studies panel save`; `::panel[ID]` on its own line shows them inside the notes.
6. **Conclude** with `--status concluded --outcome adopted|ruled_out|inconclusive` and a
   `decision` (Markdown, via `--json`). No outcome: `STUDY_OUTCOME_REQUIRED`.
7. **Distill claims** with `--study ID` and citations, and charts with `randl knowledge panel save`;
   **supersede** a claim a later result replaces, or mark one `--validity historical` when it no
   longer applies.

```sh
randl areas set --project team/navigation --areas 'Model,Exploration' --by me
randl studies save --project team/navigation --id width --title 'Does a wider policy learn faster?' \
  --area Model --status active --baseline team/navigation/base01 --metrics eval/return \
  --json '{"hypothesis": "Doubling the hidden layer raises return at equal updates"}' --by me
randl studies attach --project team/navigation --id width --runs team/navigation/wide02 --note 'Started before the study' --by me
randl studies get --project team/navigation --id width
randl studies panel save --project team/navigation --id width \
  --panel-json '{"id": "return", "plugin": "line", "metric": "eval/return"}' --by me
randl studies save --project team/navigation --id width --summary 'Wider learns faster up to 1024 units.' --by me
randl studies save --project team/navigation --id width --status concluded --outcome adopted \
  --json '{"decision": "Adopt the 1024-unit layer: return rose by 11 at update 20000."}' --by me
randl knowledge save --project team/navigation --id width-helps --area Model --study width \
  --title 'A wider policy reaches a higher return' --body-file claim.md --cite team/navigation/wide02@10000 --by me
randl knowledge supersede --project team/navigation --id width-helps --new-id width-saturates \
  --title 'Width helps up to 1024 units' --body-file claim.md --cite team/navigation/wide03@20000 --by me
randl knowledge list --project team/navigation --validity current
```

- **Versions.** Studies and claims keep every version. Pass the `version` you read
  (`--version N`); `STUDY_CONFLICT` or `CLAIM_CONFLICT` means someone saved after you read:
  get it again, merge, save. `randl studies attach` and `detach` take no version.
- **Fields without flags** (`hypothesis`, `decision`, `waits_on`, `source`, `panels`,
  `metric_options`) go in `--json`. Omitted fields keep their value; `--notes-file` replaces the
  whole notes and `panels` the whole list. A report panel is a workspace panel with its `id`,
  optional `runs` (default: the study's visible arms and baseline, or a claim's cited runs),
  `width` and `caption`; `randl studies panel save|remove` changes one without a version check.
- **Read-only claim fields:** `supersedes`, `legacy_topic` (a topic imported from an earlier
  ledger) and `created_by`. A new claim records the current best recipe in `recipe_run`.
- **Lists:** `randl knowledge list` returns every validity unless `--validity` narrows it;
  `--run RUN` on either list finds the studies or claims of one run, and `--sort updated` or
  `--sort created` (newest first, `--order asc` for oldest) shows what changed or appeared lately.

## 5. Evidence and corrections

Import an evaluation made earlier as its own run:

```http
POST /api/tools/evidence_save

{"project": "team/navigation", "id": "eval-wide02", "job_type": "evaluation", "created": "2026-01-15T09:00:00Z", "examines": ["team/navigation/wide02"], "summary": {"success_rate": 0.73}, "by": "eval-script"}
```

Write values computed after training into history (match a record by a logged field):

```sh
randl runs write-history --id team/navigation/wide02 \
  --rows '[{"match": {"update": 10000}, "values": {"audit/success": 0.73}}]' --dry-run --by me
```

Drop `--dry-run` once every row reports `merged` or `added`. Rename metric keys so old runs compare
with new ones with `randl runs rename-metrics --id RUN --rename old=new --by me` (prints undo IDs).

## Checklist

- [ ] `randl status` answers, against the server the user named (never guess a production one).
- [ ] Each change carries `--by`.
- [ ] Arms of a study log `lineage.study`, are bound to one of its plans, or are attached.
- [ ] A concluded study has its outcome and decision, and its claims cite runs.
- [ ] Verified by reading back (`randl studies get`, `randl knowledge get`,
      `randl journal list --run RUN`, `randl runs show --id RUN`).
