---
name: randl-planning
description: Plan training runs in randl and run its GPU queue - register hosts, their GPUs and the SSH tunnels (connectors) that connect them, write plans with GPU requests, exact configs and the study each run is an arm of, reorder, claim, release and cancel queued plans, write resume plans, and build a host agent against plan_claim that logs each run's plan and study. Use when asked to queue or schedule runs, queue the arms of a study, allocate GPUs, or write the per-host agent that launches randl plans.
---

# Planning and the GPU queue in randl

Plans are runs to try next: execution and GPU scheduling only. What a plan investigates is its
study (the randl-tracking skill opens, judges and concludes studies). Waiting plans form one
queue; host agents report free GPUs to `plan_claim` and get a plan with its exact config and
GPU IDs. Details:
[planning guide](../../../docs/guides/planning.md),
[tools](../../../docs/reference/tools.md#planning).

> **Finding the docs.** Links here are relative to the randl repository, where this skill lives
> in `.claude/skills/randl-planning/`. If the skill was loaded through a symlink (for example from
> `~/.claude/skills/randl-planning`), a link may not resolve: resolve the symlink to the checkout with
> `readlink -f ~/.claude/skills/randl-planning/SKILL.md`, then read `docs/` at the root of that
> checkout (`git -C "$(dirname "$(readlink -f ~/.claude/skills/randl-planning/SKILL.md)")" rev-parse --show-toplevel`).

Setup as in the tracking skill: `RANDL_URL`, `RANDL_API_KEY` if set, `alias randl=…`, and
`--by NAME` on every change.

## 1. Register a host, its GPUs and its connector (once per host)

The person can do all of this in the dashboard: Plans → **Hosts**, or App settings → Hosts.

Hosts belong to the server; their name is what runs log in `lineage.compute`.

```sh
randl hosts save --host gpu-a --hostname node-a.lab.example --json '{"settings":{"python":"/opt/venv/bin/python","checkout":"/srv/navigation"}}' --by me
```

`hostname` is what the machine reports (`hostname`); `settings` are strings for the host's
agent, which randl only stores. `--rename-to NEW` renames and keeps the old name as an alias.

GPUs are per project. Indices are PCI order, as `nvidia-smi` prints them; a new host is added
with its first GPUs.

```sh
randl gpus save --project team/navigation --host gpu-a --gpus 0,1,2,3 --model 'RTX 4090' --memory-gb 24 --by me
randl gpus save --project team/navigation --host gpu-a --gpus 3 --reserved --note 'Interactive use' --by me
randl gpus list --project team/navigation
```

`--reserved` = never allocated; `--allowed` undoes it; `--replace` drops the host's other GPUs.
Removing a GPU or host that a running run or claimed plan holds is refused (`GPU_IN_USE`).

If the host reaches the server through an SSH reverse tunnel, make it a connector; the server
(started with `--connectors`) runs, checks and restarts it:

```sh
randl connectors save --host gpu-a --destination trainer@gpu-a --by me
randl connectors list   # state: up, connecting, failing (problem: port_in_use, check_failed, check_unavailable, ssh_exited), stopped, off
```

The destination is an alias from the server user's SSH config or `user@host`; the remote port
defaults to the server's own. `port_in_use` while a hand-run tunnel still holds the port is
expected: it takes over once that tunnel stops. Never stop tunnels or tmux sessions you did not
start; ask the person.

## 2. Write a plan

```sh
randl plans save --project team/navigation --id v5 --name v5_wider_still \
  --json '{"study": "width", "change": "Hidden layer widened from 512 to 1024 units", "hypothesis": "The gain from width has not saturated", "rule": "Stop if return trails v2 by 10 at update 15000", "baseline": "team/navigation/wide02", "resources": {"gpus": 2, "min_memory_gb": 24}}' \
  --config-yaml-file configs/v5.yaml --by me
```

- `study`: the study the run is an arm of (must exist: `LEDGER_NOT_FOUND`; `null` removes it).
  Changing it on a claimed or started plan leaves the claim, GPUs, status and run alone.
- `resources`: `gpus` (on one host), optional `min_memory_gb`, `model` (substring), `hosts`.
- `config_yaml` is returned verbatim to the agent: pass the real file, not a summary. randl
  derives where the run starts (`starts_from`) and its `updates` from it; there are no fields
  for them. Before saving, check them and draft `change` with `randl plans derive` (same
  `--config-yaml-file`, with the baseline in `--json`).
- `estimated_hours`: how long it runs, in hours, when you know better than the measured pace.
  Without it the timeline uses the derived updates at the pace measured on the host; a running
  run's measured progress always wins.
- Order with `queue` (position) or `after`: `"plan:v4"` may start once v4 starts (is claimed),
  on any host; a run ID, once that run ends.
- Re-saving identical content reports `unchanged`; omitted fields keep their values.

## 3. Work the queue

```sh
randl plans queue --project team/navigation
randl plans move --project team/navigation --id v6 --before v5 --by me
randl plans claim --project team/navigation --host gpu-a --free-gpus 0,1,3 --by gpu-a-agent --dry-run
```

| Need                                 | Do                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Release a claim whose run never ran  | `randl plans save --project P --id ID --json '{"status": "planned"}' --by me`                                |
| Cancel, keep in history              | `randl plans save --project P --id ID --json '{"status": "cancelled"}' --by me`                              |
| Delete                               | `randl plans delete --project P --id ID --by me`                                                             |
| See the projected start of each plan | `randl tool project_occupancy --json '{"project": "team/navigation"}'` (`unfit` lists plans no host can run) |

Allocation: head of queue first; a later plan may backfill GPUs the head cannot use; after six
hours waiting the head makes a fitting host hold GPUs for it (`status: "held"`). GPUs named by a
running run's `lineage.compute` are never given out. Claims lapse after 30 minutes without the
run logging. `started`, `done` and `stopped` are set by randl from the claim and the run.

## 4. Resume plans

To continue an existing run: `"resume_run": "team/navigation/wide02"` in the plan JSON. The
resumed run must log `lineage.plan` = the new plan's ID; resume plans never bind by name.
Saved without a `study`, a resume plan takes the resumed run's study, and the run stays an arm
of the study of the plan it first carried out.

## 5. Plans for a study

Queue each arm of a study as a plan naming it; set or change the study of an existing plan:

```sh
randl studies list --project team/navigation --status backlog
randl plans save --project team/navigation --id v6 --json '{"study": "curriculum"}' --by me
randl plans list --project team/navigation
```

`ready: true` on a backlog study means everything it waits on is met: a candidate for the next
plans. The Plans page shows these as **Backlog ready**. Move the study to `active` when its
first arm is queued (`randl studies save --project P --id ID --status active --by me`).

## 6. A host agent

Loop on each training host (the guide has a complete Python version):

1. At start, read its host with `hosts_list`: stop if `hostname` is set and differs from the
   machine's; take paths from `settings`.
2. Find free GPUs (for example `nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits`)
   and send `host_heartbeat` with the agent's version and those GPUs.
3. Call `plan_claim` (the request below).
4. On `"status": "claimed"` and no `"repeat": true`: write `plan.config_yaml` to a file and
   launch with `CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=<gpu_ids>`. The run must log
   `{"lineage": {"plan": plan.id, "study": plan.study, "compute": {...gpu_ids...}}}` at start
   (`study` only when set); that binds it to the plan and the study.
5. `"empty"` or `"held"`: launch nothing. Sleep about a minute and repeat.

```http
POST /api/tools/plan_claim

{"project": "team/navigation", "host": "gpu-a", "free_gpus": [0, 1, 3], "by": "gpu-a-agent"}
```

`repeat: true` means the claim is already yours and waiting for its run: do not launch twice.
`PLAN_HOST_UNKNOWN` means the host has no GPUs registered (step 1).

## Checklist

- [ ] Inventory matches the hardware (`randl gpus list`); each host's `hostname` is set.
- [ ] Hosts reached through a tunnel have a connector that shows `up` (`randl connectors list`).
- [ ] Every plan has `resources` and the exact `config_yaml`.
- [ ] `randl plans claim … --dry-run` returns the plan you expect before agents run.
- [ ] Plans that test a study name it in `study`.
- [ ] After launch, the plan shows `started` and its run appears in `randl plans list` and as
      an arm in `randl studies get`.
