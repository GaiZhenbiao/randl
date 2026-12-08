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

| Field            | Meaning                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `title`          | One line naming the question                                               |
| `area`           | One of the project's [areas](#areas), or empty                             |
| `priority`       | `high`, `medium` (default) or `low`; orders the backlog                    |
| `hypothesis`     | What the arms test                                                         |
| `notes`          | Living Markdown: evidence, prerequisites, what was tried                   |
| `baseline`       | The full ID of the run the arms are compared with                          |
| `metrics`        | Up to four metric keys to compare; none means the Lineage settings' metric |
| `waits_on`       | Runs, plans, studies and claims that must come first                       |
| `runs`           | Runs attached by hand, each with an optional note                          |
| `draft`          | Plan fields kept for the study's next plan                                 |
| `outcome`        | `adopted`, `ruled_out` or `inconclusive`; set only while concluded         |
| `decision`       | What the arms showed and what changes because of it                        |
| `summary`        | The current takeaway in one to three sentences of Markdown, shown first    |
| `panels`         | The charts of its [report](#reports), at most 50                           |
| `metric_options` | How each metric is shown: which way is better, a scale and a format        |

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
an arm. An arm that joined through a plan shows that plan of the study. Each arm carries its
state, verdict and progress, and what its lineage block and plan say about it:

- `change` is its plan's `change`, else the run's `lineage.change`;
- `result` is `lineage.result`, and `verdict_reason` is `lineage.verdict.reason`;
- `parent` is the run `lineage.parent.run_id` names, found by full ID, by ID within the project
  or by display name, with `lineage.parent.update`. Its `id` is null when no run matches, and a
  run that names itself has no parent.

`values` holds the recent mean of each study metric over the Lineage window, as Lineage cards
show it. `deltas` compares each metric with the baseline's at the same progress, so an arm that
has run longer than the baseline is not credited with its extra training. The arm's last
window points whose progress lies within the baseline's logged progress range of that metric
are paired with the baseline's value at the same progress, linearly interpolated between the
baseline's neighbouring points. Progress is the Lineage settings' `progressKey`, read from the
history record that logged the metric. Where a run's progress goes back at some step, because
it resumed from an earlier checkpoint in the same W&B run or its progress restarted at 0, the
records from that step on replace its earlier records at progress values at least the new one,
as a resume truncates the history it repeats. Both the baseline's curve and the arm's last
window points are taken after those replacements. Each delta is
`{value, at, baseline}`: the difference of the two means, the largest progress used and the
baseline's mean. When either run never logged the progress key, or logs it only in records
apart from the metric, the delta falls back to the difference of the recent means with `at`
null; an arm with no point inside the baseline's range, or without data, has a null delta.

`changes` lists the config keys that differ from the baseline as `{key, from, to}`, leaving out
the Lineage settings' ignored, parent and identity keys, with `count` the true total and at
most 200 items; a key absent from one run has no `from` or `to`. When the parent is another
arm of the same study, `parent_changes` lists the keys that differ from it in the same shape,
so a chain of arms shows what each step changed; otherwise it is null. The study's plans that
have no run yet are listed with their queue position.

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

### Reports

A study's `summary` states its current takeaway and sits apart from the notes. Its report
charts are `panels`: workspace panels without a section, each with an `id` of up to 64 letters,
digits, `_`, `.` or `-` that is unique in the study. Beside the workspace fields, a report panel
may name the `runs` it shows, at most 100 full run IDs; without them it shows the study's
visible arms and its baseline. `width` is `half`, the default, or `full`, and `caption` is a
line of Markdown. Each panel is checked as `panel_add` checks a workspace panel: its plugin
must be an enabled panel plugin, never an extension (`PLUGIN_NOT_PANEL`), its option values must
be valid (`PLUGIN_OPTION_INVALID`), and computed metrics need a plugin that offers them.
`metric` defaults to the first of `metrics` or the first computed metric, and `title` to
`metric`. A run that no panel of the report showed before must exist (`RUN_NOT_FOUND`), so a report
keeps a run that was deleted later.

`study_save` with `panels` replaces the whole list.
[`study_panel_save`](../reference/tools.md#study_panel_save) inserts or replaces one panel by its
`id` without a version check: a replaced panel keeps its place and a new one goes last, unless
`position` places it. [`study_panel_remove`](../reference/tools.md#study_panel_remove) removes
one by its `id`. Each change is a new version of the study.

```sh
randl studies save --project team/navigation --id width --summary 'Wider learns faster up to 1024 units.' --by me
randl studies panel save --project team/navigation --id width \
  --panel-json '{"id": "return", "plugin": "line", "metric": "eval/return", "width": "full"}' --by me
randl studies panel save --project team/navigation --id width --panel-id return --position 0 \
  --panel-file return.json --by me
randl studies panel remove --project team/navigation --id width --panel-id return --by me
```

A study's notes and a claim's body can place report panels between paragraphs. A line holding
only `::panel[ID]` tokens, separated by spaces, becomes one row of those panels, an ID repeated
on the line shown once; inside fenced code, or with other text on the line, it stays text.
Reference-style links find their definitions anywhere in the text, across embed lines. Panels placed this way are left out of the
**Panels** grid, which shows the rest. A Markdown image whose address is `run-file:RUN/path`
shows a file of a run, where `RUN` is the full run ID or the run's ID within the project:

```markdown
::panel[return] ::panel[success]

![Final frame](run-file:team/navigation/wide02/media/videos/eval_1000.jpg)
```

`metric_options` sets, by metric key and for at most 20 metrics, how the study shows a value:
`goal` is `max` or `min`, the direction that colours a delta as better; `scale` is a multiplier
such as an episode count, shown as `k/scale` as the Lineage settings' scale is; and `format`
`percent` shows a value in [0, 1] as a percentage. A metric without options takes the Lineage
settings when it is their metric, and otherwise shows as a plain number with no delta colour.

Rendered summaries, notes, decisions, claim bodies and captions link the references they
contain. A run links by its full ID, its ID within the project, or a display name no other run
shares; a short name such as `v849` links when exactly one run is named `v849` or starts with
`v849_`. Claim and study IDs link inside code spans, and in plain text only when they contain a
hyphen. Text inside links and code blocks is never linked.

```sh
randl studies save --project team/navigation --id width \
  --json '{"metric_options": {"eval/success": {"goal": "max", "format": "percent"}}}' --by me
```

### Concluding

Judge each arm with its [verdict](#verdicts), then conclude the study with its outcome and
decision, and record what it established as [claims](#knowledge):

```sh
randl studies save --project team/navigation --id width --status concluded --outcome adopted \
  --json '{"decision": "Adopt the 1024-unit layer: return rose by 11 at update 20000."}' --by me
```

Deleting a study keeps its versions; plans and claims that name it keep the ID.

On the **Studies** page, studies sit under status tabs with search and an area filter; where the
header has no room for the tabs, they sit above the list. The sort
button at the top of the list orders a tab by last modification or creation, newest or oldest
first, and each row then shows that time; the page's own order puts backlog studies by priority
and the rest by last modification.

The open study reads from top to bottom. Its header names the study, with pills that change its
status, area, priority and, once concluded, outcome, and a second row of actions: **Queue plan**
opens the plan editor for the study, **Compare in Workspace** and **View in Lineage** open its
runs there, and **Edit details** edits its fields. Choosing Concluded asks for the outcome and
decision. A callout follows with the hypothesis and the current state, the `summary`, which its
pencil edits in place, then the decision once concluded, what the study waits on and the claims
distilled from it, with **Distill claim**.

The arms table lists the baseline, the arms and the waiting plans. Each arm shows its `change`,
the run it started from with the update, and its `result`. Its **N keys** badge lists the changed
config keys as `key: from → to`, against the parent arm when there is one, with a switch to the
baseline. Metric columns carry short headers, the full key in their tooltip, and each delta
reads `value @ u<update>`, the update it was matched at. The gear sets each metric's format and
goal (`metric_options`), and the verdict pill sets the run's [verdict](#verdicts), with the
lineage verdict's reason as its tooltip. Checkboxes choose which arms the panels draw, **All**
and **Hide rejected** set them at once, and the choice is kept in this browser. Hovering a row
highlights the run in every panel.

The **Panels** section shows the report panels, or a line chart of each study metric while the
study has none. **Add panel** opens the panel editor with three more fields: the runs it shows,
its width and its caption. Each panel's menu edits, duplicates, moves or deletes it. Changing a
default chart stores all of them, the changed one in its place, and deleting one stores the
others; a single default chart has no **Delete**. Evidence runs
attached by hand follow, then the notes. **Attach run or diagnostic** attaches a run.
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
| `panels`        | Charts shown with the claim, as a study's [report panels](#reports)         |
| `legacy_topic`  | Read only: the topic of a claim imported from an earlier ledger, else empty |
| `created_by`    | Read only: who first wrote it; later edits change only `by`                 |

```sh
randl knowledge save --project team/navigation --id width-helps --area Model --study width \
  --title 'A wider policy reaches a higher return' --body-file claim.md \
  --cite team/navigation/wide02@10000 --by me
randl knowledge list --project team/navigation --validity current --area Model
randl knowledge get --project team/navigation --id width-helps
```

A claim's `panels` follow the rules of a study's [report panels](#reports); a panel without
`runs` shows the runs the claim cites. `claim_save` with `panels` replaces the list, and
[`claim_panel_save`](../reference/tools.md#claim_panel_save) and
[`claim_panel_remove`](../reference/tools.md#claim_panel_remove) change one panel, each change
a new version:

```sh
randl knowledge panel save --project team/navigation --id width-helps \
  --panel-json '{"id": "return", "plugin": "line", "metric": "eval/return"}' --by me
randl knowledge panel remove --project team/navigation --id width-helps --panel-id return --by me
```

`knowledge list` returns claims of every validity unless `--validity` names one (`--validity all`
is the same as leaving it out); `--status`, `--study` and `--run` (claims citing that run)
narrow it further. `--sort updated` or `--sort created` lists claims by last modification or
creation, newest first unless `--order asc`; `studies list` takes the same two flags.

### Supersession

When a later result replaces a claim, supersede it. One step creates the new claim (its area,
status, study and panels default to the old claim's), points the old one at it with `superseded_by`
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
whose rows show their area and that time. The open claim shows beside the list with its body,
its report panels and a link to the claim that superseded it. A claim without panels shows a
chart of its cited runs on the Lineage metric, marking each cited update. **Add panel** adds a
report panel; adding the first one, or changing the default chart, keeps that chart as a panel,
and the default chart alone has no **Delete**. **Supersede…** replaces
the open claim.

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
