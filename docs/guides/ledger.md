# Experiment ledger

Beside its runs, each project keeps what was learned from them: studies, knowledge (claims),
run journals, verdicts, the best recipe and evidence, filed under the project's areas. The
ledger lives in randl's database, is edited through
[tools](../reference/tools.md#experiment-ledger) (each also a CLI command), and is never sent to
or read from the W&B SDK.

Every ledger record follows the same rules:

- **Caller-chosen IDs.** You name each record, so repeating a request changes nothing and a
  backfill script can run twice.
- **`by`.** Every change names its author, and the audit log keeps it with the arguments.
- **`dryRun`.** Reports `created`, `updated` or `unchanged` without writing.
- **`source`.** Studies, claims, journal entries, recipe promotions, plans and evidence may carry
  `{document, section, lines: [first, last], quote}`, shown as where the record came from.

The built-in Assistant cannot use the ledger tools; scripts, the CLI and coding agents can.

## Studies

A study is one investigation: a hypothesis, the baseline it is judged against, and the runs
that test it, its **arms**. It moves through four statuses:

| Status      | Meaning                                                                |
| ----------- | ---------------------------------------------------------------------- |
| `backlog`   | Not started; ordered by priority. The default for a new study.         |
| `active`    | Its arms are running or waiting for a verdict.                         |
| `parked`    | Set aside without a conclusion.                                        |
| `concluded` | Decided. Needs an `outcome`: `adopted`, `ruled_out` or `inconclusive`. |

Saving a study as `concluded` without an outcome is refused with `STUDY_OUTCOME_REQUIRED`;
moving it to any other status clears the outcome. The `decision` field holds the decision
summary in Markdown.

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `title`      | One line naming the question                                               |
| `area`       | One of the project's [areas](#areas), or empty                             |
| `priority`   | `high`, `medium` (default) or `low`; orders the backlog                    |
| `hypothesis` | What the arms test                                                         |
| `notes`      | Living Markdown: evidence, prerequisites, what was tried                   |
| `baseline`   | The full ID of the run the arms are compared with                          |
| `metrics`    | Up to four metric keys to compare; none means the Lineage settings' metric |
| `waits_on`   | Runs, plans, studies and claims that must come first                       |
| `runs`       | Runs attached by hand, each with an optional note                          |
| `draft`      | Plan fields kept for the study's next plan                                 |
| `outcome`    | `adopted`, `ruled_out` or `inconclusive`; set only while concluded         |
| `decision`   | What the arms showed and what changes because of it                        |

```sh
randl areas set --project team/navigation --areas 'Model,Exploration' --by me
randl studies save --project team/navigation --id width --title 'Does a wider policy learn faster?' \
  --area Model --status active --priority high --baseline team/navigation/base01 \
  --metrics eval/return,eval/success \
  --json '{"hypothesis": "Doubling the hidden layer raises return at equal updates"}' --by me
randl studies list --project team/navigation --status active
randl studies get --project team/navigation --id width
```

### Arms

A study has many runs, and a run belongs to a study when any of these holds:

- it logs `lineage.study` equal to the study's ID (see
  [the lineage block](../reference/lineage-block.md));
- it is bound to a [plan](planning.md#2-write-plans) whose `study` is the study's ID: the plan
  it logs as `lineage.plan`, or any plan whose run it is (bound by `lineage.plan` or by name).
  A run resumed under a [resume plan](planning.md#resume-plans) logs the new plan, while the
  plan it first carried out keeps it as its run, so it stays in that plan's study;
- it is attached to the study;
- it is the study's baseline.

Attach runs that did not log the study, such as runs started before it or diagnostics:

```sh
randl studies attach --project team/navigation --id width --runs team/navigation/wide02 \
  --note 'Started before the study' --by me
randl studies detach --project team/navigation --id width --runs team/navigation/wide02 --by me
randl studies list --project team/navigation --run team/navigation/wide02
```

A run listed twice in `runs`, or attached again, is attached once, with its first note.

[`study_get`](../reference/tools.md#study_get) lists the baseline first, then the arms. An
evaluation, diagnostic or calibration run attached only by hand is listed as evidence, not as
an arm. Each arm carries its state, verdict, progress, the recent mean of each study metric
over the Lineage window (as Lineage cards show it), its delta against the baseline's value,
and how many config keys differ from the baseline, with the first six named. An arm that joined
through a plan shows that plan of the study. The study's
plans that have no run yet are listed with their queue position.

[`studies_list`](../reference/tools.md#studies_list) orders studies active, backlog, parked,
then concluded, and adds to each:

- `activity`: its arms running and finished, and its plans still queued;
- `needs_verdict`: the study is active, has at least one arm, and nothing of it is running or
  queued;
- `ready`: everything in `waits_on` is met.

An item in `waits_on` is met when its run exists and is not running, its plan is done, stopped
or cancelled, its study is concluded, or its claim exists. `study_get` returns each with its
live state; an item that no longer exists is unmet, with state `missing`.

### Notes and versions

Every change to a study keeps the previous version. A save may name the `version` it started
from; a save over a newer version is refused with `STUDY_CONFLICT`, so two editors cannot
overwrite each other's notes. Omitted fields keep their value, and saving the same content
reports `unchanged` without a new version. Attaching and detaching runs takes no version.

```sh
randl studies save --project team/navigation --id width --notes-file width.md --version 3 --by me
```

### Concluding

Judge each arm with its [verdict](#verdicts), then conclude the study with its outcome and
decision, and record what it established as [claims](#knowledge):

```sh
randl studies save --project team/navigation --id width --status concluded --outcome adopted \
  --json '{"decision": "Adopt the 1024-unit layer: return rose by 11 at update 20000."}' --by me
```

Deleting a study keeps its versions; plans and claims that name it keep the ID.

On the **Studies** page, studies sit under status tabs with search and an area filter. The sort
button at the top of the list orders a tab by last modification or creation, newest or oldest
first, and each row then shows that time; the page's own order puts backlog studies by priority
and the rest by last modification. The open study shows its arms against the baseline, a chart of the baseline and arms, its waiting plans,
notes and the claims distilled from it. **Queue plan** opens the plan editor for the study,
**Attach run or diagnostic** attaches a run, and a concluded study offers **Distill claim**.
The Lineage panel and a run's overview link to the studies the run belongs to.

## Knowledge

A claim is a Markdown statement of what a project established or ruled out, citing the runs
(and updates) it rests on. Claims are the project's knowledge, filed by area.

| Field           | Meaning                                                                     |
| --------------- | --------------------------------------------------------------------------- |
| `status`        | `established` or `ruled_out`                                                |
| `validity`      | `current` (default), `superseded` or `historical`                           |
| `superseded_by` | The claim that replaced this one                                            |
| `supersedes`    | The claims this one replaced (read only)                                    |
| `study_id`      | The study it was distilled from                                             |
| `recipe_run`    | The best recipe when the claim was made; captured on creation unless given  |
| `citations`     | Runs, optionally at an update, each with an optional note                   |
| `legacy_topic`  | Read only: the topic of a claim imported from an earlier ledger, else empty |
| `created_by`    | Read only: who first wrote it; later edits change only `by`                 |

```sh
randl knowledge save --project team/navigation --id width-helps --area Model --study width \
  --title 'A wider policy reaches a higher return' --body-file claim.md \
  --cite team/navigation/wide02@10000 --by me
randl knowledge list --project team/navigation --validity current --area Model
randl knowledge get --project team/navigation --id width-helps
```

`knowledge list` returns claims of every validity unless `--validity` names one (`--validity all`
is the same as leaving it out); `--status`, `--study` and `--run` (claims citing that run)
narrow it further. `--sort updated` or `--sort created` lists claims by last modification or
creation, newest first unless `--order asc`; `studies list` takes the same two flags.

### Supersession

When a later result replaces a claim, supersede it. One step creates the new claim (its area,
status and study default to the old claim's), points the old one at it with `superseded_by`
and marks it `superseded`; both changes are versioned, and repeating the step changes nothing.
A claim cannot supersede itself (`CLAIM_SUPERSEDE_SELF`), nor be replaced by a claim whose own
chain of `superseded_by` leads back to it (`CLAIM_SUPERSEDE_CYCLE`). `--version` names the old
claim's version as read (`CLAIM_CONFLICT` when it changed since), and `--recipe-run` gives the
new claim's recipe run; `supersede` refuses `--validity`, `--superseded-by` and `--run`.

```sh
randl knowledge supersede --project team/navigation --id width-helps --new-id width-saturates \
  --title 'Width helps up to 1024 units' --body-file claim.md \
  --cite team/navigation/wide03@20000 --version 2 --by me
```

Saving a claim with `superseded_by` set directly marks it `superseded` unless `validity` is
given; clearing `superseded_by` to `null` makes a superseded claim `current` again unless
`validity` is given.

A claim that no longer applies but was not replaced, such as one about a retired environment,
is marked `historical`:

```sh
randl knowledge save --project team/navigation --id dense-reward --validity historical --by me
```

Every edit keeps the previous version. A save may name the `version` it started from; a save
over a newer version is refused with `CLAIM_CONFLICT`. Deleting a claim keeps its versions. A
run's overview and its Lineage panel list the claims that cite it.

The **Knowledge** page lists claims by area, current ones by default, with search and filters
for area, type (established or ruled out) and validity. The sort button at the top of the list
orders the claims by last modification or creation instead, newest or oldest first, as one list
whose rows show their area and that time. The open claim shows beside the list
with one chart of its cited runs on the Lineage metric, marking each cited update, and links
to the claim that superseded it. **Supersede…** replaces the open claim.

## Areas

Areas are a project's ordered list of subjects, such as `Model` or `Exploration`, that studies
and claims are filed under. A study's or claim's `area` must be empty or one of them
(`AREA_UNKNOWN` otherwise). Edit them in the project's **Settings → Areas**, or:

```sh
randl areas get --project team/navigation
randl areas set --project team/navigation --areas 'Model,Exploration,Rewards' --by me
randl areas set --project team/navigation --rename Rewards=Reward --by me
```

The CLI splits `--areas` at commas and `--rename` at `=`, so an area name holding either needs
the tool itself:
`randl tool project_areas_update --json '{"id": "team/navigation", "areas": ["Model, large"]}'`.

`--areas` replaces the list, in order. Removing an area that a study or claim still uses is
refused with `AREA_IN_USE`, with how many of each use it. `--rename` renames an area
everywhere in one step, saving each study and claim under it as a new version; renaming onto
an existing area merges the two.

## Run journals

A journal is a run's dated log, separate from its notes. Entries are only ever added, optionally
at an update:

```sh
randl journal add --run team/navigation/wide02 --update 8000 \
  --text "Return jumped after the entropy bonus decayed." --by me
randl journal list --run team/navigation/wide02
```

`--key` gives an entry an ID, so a script can add it again safely; without one, the run,
update and text identify it.

## Verdicts

A run's verdict is a tag: `verdict:adopted`, `verdict:rejected` or `verdict:running`. Tags win
over `lineage.verdict.status`, whose `reason` is shown either way. Set them when a run ends:

```sh
randl runs update-meta --id team/navigation/wide02 \
  --add-tags verdict:adopted --remove-tags verdict:running \
  --merge '{"lineage": {"result": "Return 120 at update 10000, +20 over v1"}}' --by me
```

## The stopped state

A run that ended on purpose before its plan is **stopped**: a purple square wherever its state
appears, with the reason on its run page and in Lineage. Run lists report it as `killed`, as
W&B does.

- A run stopped from randl (**Stop** in the runs table, or `randl runs stop`) is stopped when its
  SDK ends.
- A run stopped elsewhere is marked afterwards:

```sh
randl runs set-state --id team/navigation/lr03 --state stopped \
  --reason "Return fell behind v2 after update 12000" --by me
```

A running run is refused with `RUN_STATE_RUNNING`; mark it once it ends. The mark survives a
later finish report or re-upload from the SDK. If the same run is resumed and logs new history
after the mark, it is running again: the mark and its reason are cleared, and the audit log
records the resume. `--state finished` (or `failed`, `crashed`) undoes a mark.

## Best recipe

The recipe is the run the project builds on, with since when and why. Promoting a run keeps
every earlier promotion as history; the recipe's card on the Lineage page carries a star.

```sh
randl recipe set --project team/navigation --run team/navigation/wide02 \
  --reason "Best return at equal compute" --by me
randl recipe get --project team/navigation
```

## Evidence

Evaluations, diagnostics and calibration studies are runs of their own with a `job_type` of
`evaluation`, `diagnostic` or `calibration`, naming the runs they examine in
`lineage.examines`. The examined run's Lineage panel lists them and their files, claims can
cite them, and studies can attach them.

Log one with the SDK (`wandb.init(job_type="evaluation", config={"lineage": {"examines": [...]}})`),
or import one made earlier with [`evidence_save`](../reference/tools.md#evidence_save), dated
when it was made. Files are either uploaded afterwards with
`PUT /upload/<entity>/<project>/<id>/<name>` or kept as references to a host and path.

## Correcting stored runs

Three tools change a finished run's stored data. They are not available to the Assistant, and
each change is audited with its `by`.

| Task                                                     | Command                                             | Tool                                                               |
| -------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| Change config keys, tags, notes or summary keys          | `randl runs update-meta`                            | [`run_metadata_update`](../reference/tools.md#run_metadata_update) |
| Rename metric keys so older runs compare with newer ones | `randl runs rename-metrics` (undo with `--undo ID`) | [`run_metrics_rename`](../reference/tools.md#run_metrics_rename)   |
| Write values into history, such as late audit results    | `randl runs write-history`                          | [`run_history_write`](../reference/tools.md#run_history_write)     |

- `update-meta`: `--config` replaces top-level keys (`null` removes one); `--merge` deep-merges
  into them (a `null` leaf removes that key). Keys starting with `_` belong to the SDK and are
  refused. The run's state, history and files are untouched.
- `rename-metrics`: rewrites history records, chart points, media, the metric index, summary and
  `define_metric` settings. An existing target is refused unless `--combine`; every rename
  returns an undo ID.
- `write-history`: each row names its record by a logged field (`{"match": {"update": 10000},
"values": {...}}`) or by `step`. A conflicting stored value is refused unless `--replace`;
  one refused row refuses the whole request. `--dry-run` reports what each row would do. While
  the run is running, rows merge into its records but add none, because its SDK streams the next
  history lines; add records once it has stopped. A value at a metric's latest step also becomes
  its summary value.

```sh
randl runs write-history --id team/navigation/wide02 \
  --rows '[{"match": {"update": 10000}, "values": {"audit/success": 0.73}}]' --by audit-script
```

## Comparing runs

Lineage cards show the mean of the metric's last N values (**Recent mean over** in Lineage
settings), and the open run's panel compares the selected runs with it at matching updates.
From a script:

```sh
randl tool runs_compare --json '{"baseline": "team/navigation/wide02", "runs": ["team/navigation/lr03"], "metric": "eval/return"}'
```
