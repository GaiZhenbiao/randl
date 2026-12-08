# Planning and the GPU queue

The **Plans** page holds what runs next and where: the project's best recipe, a timeline of
its GPUs and the queue of planned runs. Host agents, small programs on each training machine,
take their work from the queue: they report the GPUs they see free and get back a plan with its
exact config and the GPU IDs to launch on. What a plan investigates lives in its
[study](#5-studies).

```text
 plan (planned) ──plan_claim──▶ started ──run ends──▶ done
     │   ▲                        │                  stopped (stopped, crashed, failed)
     │   └── set back to planned ─┘
     └──▶ cancelled
```

## 1. Hosts, GPUs and connectors

Open **Hosts** in the Plans page header, or **App settings → Hosts**, to see and edit them. Each
host is a card: open it to change the host, its GPUs in the project and its connector.

### Hosts

A host is a machine runs train on, named by the label its runs log in `lineage.compute` (such
as `gpu-a`). Hosts belong to the server, so every project names a machine the same way. Each
host keeps:

- `hostname`: the name the machine reports, so its agent can check that it runs on this host.
- `settings`: strings for the host's agent, such as its Python and checkout paths. randl stores
  and returns them and never reads them.
- `note`, and `heartbeat`: the agent's last [`host_heartbeat`](../reference/tools.md#host_heartbeat),
  with its version and the GPUs it saw free.

```sh
randl hosts save --host gpu-a --hostname node-a.lab.example --json '{"settings":{"python":"/opt/venv/bin/python","checkout":"/srv/navigation"}}' --by me
randl hosts list
```

**Renaming** a host (`--rename-to`, or the Name field) moves randl's own records to the new name
in one step: GPU lists, plans' GPU requests, allocations and claims, study drafts and the
connector. Runs keep the name they logged, so the old name stays an alias: runs that logged it
count as this host on the timeline and in the queue, and `gpus_save`, `plan_claim` and
`host_heartbeat` accept it. A name another host uses, or has used, is refused.

**Deleting** a host removes its GPUs in every project and its connector. randl refuses
(`GPU_IN_USE`) while a running run or a claimed plan holds one of its GPUs.

### GPUs

Each project lists the GPUs it may use on each host. A GPU is identified by its host and its
index in PCI order, as `nvidia-smi` shows it:

```sh
randl gpus save --project team/navigation --host gpu-a --gpus 0,1,2,3 --model 'RTX 4090' --memory-gb 24 --by me
randl gpus save --project team/navigation --host gpu-b --gpus 0,1 --model H100 --memory-gb 80 --by me
randl gpus save --project team/navigation --host gpu-b --gpus 1 --reserved --note 'Interactive use' --by me
randl gpus list --project team/navigation
```

- A host that is new to the server is added with its first GPUs.
- `--reserved` keeps a GPU listed but never allocated; `--allowed` lifts that.
- `--replace` removes the host's other GPUs, for a machine whose cards changed.
- `randl gpus delete --project team/navigation --host gpu-b` removes the host's GPUs from the
  project.
- Removing a GPU that a running run or a claimed plan holds is refused (`GPU_IN_USE`, naming the
  holder); remove it once it is free.

In the Hosts drawer, **Add GPUs** takes a range such as `0-7` with a model and memory; the GPU
rows edit model, memory, whether plans may get it, and a note.

### Connectors

A connector is how a host reaches this server: an SSH reverse tunnel that the server keeps up,
so the host's agent and training runs reach randl on the host's own `127.0.0.1`. The server
runs

```text
ssh -N -R <remote_bind>:<remote_port>:<server address>:<server port> <destination>
```

with `BatchMode`, `ExitOnForwardFailure` and keepalives, as the user the server runs as, with
that user's keys and SSH config. It opens its own connection (`ControlPath=none`), so
stopping it frees the port even when the SSH config shares connections.

| Field           | Meaning                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| `destination`   | An alias from that user's SSH config, or `user@host`                       |
| `remote_bind`   | Where the forward listens on the host; default `127.0.0.1`                 |
| `remote_port`   | Its port there; empty: the port this server listens on                     |
| `check_seconds` | Seconds between checks; default 40                                         |
| `failures`      | Failed checks in a row before the tunnel restarts; default 3               |
| `enabled`       | Whether the server keeps it up; the drawer's **Start** and **Stop** set it |

```sh
randl connectors save --host gpu-a --destination trainer@gpu-a --by me
randl connectors list
randl connectors restart --host gpu-a
```

Every `check_seconds` the server runs `curl` on the host over ssh against the forwarded port;
any HTTP answer counts, a 401 from a server with an API key included. A host without `curl`
shows `check_unavailable`, which never restarts the tunnel.
A failed check counts only while this server answers locally, so a pause of the server itself
never restarts tunnels. After `failures` failed checks in a row it stops its ssh and starts a
new one. An ssh that exits is started again after a backoff of 5 seconds, doubling to 5
minutes. The drawer and `connector_list` show each connector's state (up, connecting, failing,
stopped), its last good check and its recent log. `port_in_use` means another process holds
the port on the host, such as a tunnel started by hand; the connector keeps retrying and takes
the port once it is free.

The server stops only the ssh processes it started, by their PID: on **Stop**, when a connector
is removed or changed, and when the server shuts down. It keeps their PIDs in
`connectors.pids.json` in the data directory, so a server that was killed stops the tunnels it
left behind when it starts again, if their command lines still match.

Connectors run only on a server started with `randl serve --connectors` (or
`createServer(directory, { connectors: true })`). A server started without it, such as one
on a copy of the data, keeps them saved and shows them as not running.

Anyone who can use the server's API can change connectors, and with them what the server runs
ssh against. On a server with an API key that means whoever holds the key; on a local server
without one, any process that reaches its port, including those on a host through its tunnel.
The destination, address and port are checked strictly, so they cannot become ssh options or
shell text. The Assistant cannot use the host and connector tools.

## 2. Write plans

A plan is a run to try: its name, what it changes and why, the rule for judging it, its exact
config file, and a **GPU request**:

```sh
randl plans save --project team/navigation --id v5 --name v5_wider_still \
  --json '{"study": "width",
           "change": "Hidden layer widened from 512 to 1024 units",
           "hypothesis": "The gain from width has not saturated",
           "rule": "Stop if return trails v2 by 10 at update 15000",
           "baseline": "team/navigation/wide02",
           "resources": {"gpus": 2, "min_memory_gb": 24}}' \
  --config-yaml-file configs/v5.yaml --by me
```

| Field                     | Meaning                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `resources.gpus`          | How many GPUs, all on one host.                                                                                                     |
| `resources.min_memory_gb` | Minimum memory per GPU.                                                                                                             |
| `resources.model`         | A model name to match, case-insensitive substring (`4090`, `H100`).                                                                 |
| `resources.hosts`         | Hosts it may run on; any host when omitted.                                                                                         |
| `config_yaml`             | The config file text, returned verbatim to the agent that claims the plan.                                                          |
| `baseline`                | The run its result is compared with.                                                                                                |
| `study`                   | The [study](ledger.md#studies) it belongs to; its run becomes an arm of that study. `null` removes it.                              |
| `resume_run`              | A run this plan continues in its own directory (see [resume plans](#resume-plans)).                                                 |
| `estimated_hours`         | How long it runs, in hours (a number above 0, such as `14` or `2.5`), when you know better than the measured pace.                  |
| `queue` / `after`         | A queue position, or what it waits for: `plan:<id>` lets it start once that plan starts (is claimed); a run ID, once that run ends. |

The [`plan_save`](../reference/tools.md#plan_save) reference lists every field. Saving the same
plan again with the same content reports `unchanged`. Planned runs also appear on the Lineage
page as dashed cards linked from the run they start from.

### What randl derives

randl reads the rest from the config file with the project's
[lineage settings](lineage.md#runs-without-a-block), every time a plan is read; none of it is saved:

| Derived       | From                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `starts_from` | The run it resumes; else the config's `lineage.parent` block; else the first parent key (default `rl.checkpoint.initialize_from`) that holds a checkpoint path, matched to a run as the Lineage page matches runs. |
| `updates`     | The config's budget key (default `rl.algorithm.total_updates`) less its start key (default `rl.algorithm.start_update`), else less the update it starts from. A resume counts from the resumed run's progress.     |

[`plan_derive`](../reference/tools.md#plan_derive) also compares the config with the baseline's
(else with the run it starts from), drafts a change summary from the keys that differ, names the
plan ID the config's `lineage` block logs, and estimates the length at the measured pace on the
host the queue would give it. The plan editor shows all of this as you type: the name starts with
the next free version number, the ID follows the config or the name, **What it changes** starts
as the drafted summary, and **Estimated hours** shows the pace estimate until you enter one.

```sh
randl plans derive --project team/navigation --config-yaml-file configs/v5.yaml \
  --json '{"baseline": "team/navigation/wide02", "resources": {"gpus": 2}}'
```

## 3. The queue

Waiting plans form one queue for all hosts, ordered by queue position, then by the `after` chain
(a plan follows what it waits for), then by creation. A plan queued after a plan may start as
soon as that plan starts, on any host with GPUs for it; one queued after a run waits for the run
to end. The allocator and the timeline both read `after` this way:

```sh
randl plans queue --project team/navigation
randl plans move --project team/navigation --id v6 --before v5 --by me
```

On the Plans page, drag a waiting plan up or down, or use **Move earlier** and **Move later**.
Above the queue, each host's GPUs show as free, running, claimed or reserved. Each waiting plan
shows its GPU request, where and when it is projected to start and how long it runs. A plan no host can run says why: no GPUs registered, no allowed host, or too few
matching GPUs. **History** in the header lists plans that are over (done, stopped and
cancelled) by month.

### How plans are allocated

When an agent reports free GPUs, randl walks the queue head first and gives the first plan whose
request fits:

1. **Fit.** The plan's hosts include this host and enough free, allowed GPUs match its memory
   and model. It gets the lowest-numbered matching GPUs.
2. **Backfill.** A later plan may take GPUs the head cannot use yet.
3. **Head hold.** Once the head has waited six hours, a host that could run it holds its GPUs
   for it instead of backfilling (`status: "held"`).
4. **Busy GPUs.** GPUs that a running run's compute block names, or that another claim holds,
   are never given out, whatever the agent reports.

Claims are atomic: two agents never get the same plan or GPU.

### Projection and the GPU timeline

The **GPU occupancy** timeline has a row per GPU, grouped by host. It shows past runs, running
runs up to now and on to their estimated end, claimed plans, and waiting plans where the
allocator would start them (hatched). A run's bars are tinted with its run colour, stronger
while it runs.

GPUs not for plans are hidden, and so is a host whose GPUs all are. A hidden GPU's row still
shows while a run occupies it anywhere in the part of the timeline in view, such as an audit or
a run started before the GPU was reserved, so history never silently disappears: scroll back
and the rows of runs from then appear. **Show N GPUs not for plans** in the timeline's toolbar
shows them all, struck through; the browser remembers the choice.

A GPU's row is hatched for the time the inventory kept it out of plans: from when it was
reserved until it was allowed again or removed. A GPU reserved today keeps its earlier runs
unhatched, and one never reserved shows no hatch. randl records each GPU's changes between
allowed, reserved and not listed as the inventory changes, through `gpus_save`, `gpus_delete`,
the Hosts drawer, or a host's rename or deletion. A database from before this record is seeded
once from the audit log, which keeps the last 5,000 tool calls; a change older than the log
counts from the GPU's last inventory edit. The hatch keeps its size at every zoom.

A run is drawn on the GPUs its `lineage.compute` block names, for the time it logged. A run
paused and later resumed under the same run ID (no history record for over 30 minutes) draws as
separate bars, leaving its GPUs free in between; a shorter silence, such as a crash relaunched on
the same GPUs, stays one bar. A finished run without a compute block is not drawn; add one with
`run_metadata_update`:

```sh
randl runs update-meta --id team/navigation/wide02 --by backfill \
  --merge '{"lineage": {"compute": {"host": "gpu-a", "gpu_count": 2, "segments": [{"from_update": 0, "to_update": null, "host": "gpu-a", "gpu_count": 2, "gpu_ids": [0, 1]}]}}}'
```

The projection runs the same allocation rules forward in time. How long things take:

| What           | Length or end, first that is known                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A running run  | Its measured progress: the summary's `progressKey` (default `update`) toward the config's `budgetKey` (default `rl.algorithm.total_updates`) from `startKey`, at its own pace; else its plan's `estimated_hours` from when the plan started |
| A waiting plan | Its `estimated_hours`; else its derived `updates` (or the usual length on that host) at the recent pace there; else a 6-hour placeholder                                                                                                    |

The queue shows a stated estimate as "runs 14h", a length inferred from pace as "runs about
9h", and the placeholder as "length unknown"; the timeline's tooltips name the source.
Set the progress keys in Lineage settings.

## 4. Host agents

A host agent is a loop on each training machine. randl does not ship one; it is a few lines
against [`plan_claim`](../reference/tools.md#plan_claim):

```http
POST /api/tools/plan_claim

{ "project": "team/navigation", "host": "gpu-a", "free_gpus": [0, 1, 3], "by": "gpu-a-agent" }
```

The response is one of:

| `status`  | Meaning                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `claimed` | `plan` (with `config_yaml` verbatim, `resume_run`, `estimated_hours`, `study`, `starts_from`, `updates`) and `gpu_ids` to launch on |
| `empty`   | Nothing waiting fits these GPUs; `waiting` counts the queue                                                                         |
| `held`    | The head of the queue has waited too long and this host is holding GPUs for it                                                      |

The agent must then:

1. Launch the run on `gpu_ids` (with `CUDA_DEVICE_ORDER=PCI_BUS_ID` and
   `CUDA_VISIBLE_DEVICES` set from them), using `config_yaml` exactly.
2. Make the run log `lineage.plan` equal to `plan.id`, `lineage.study` equal to `plan.study`
   when it is set, and its GPUs in `lineage.compute` (see
   [the lineage block](../reference/lineage-block.md#compute)). That binds the run to the plan
   and its study.
3. Keep polling. While a claim waits for its run, the same agent reporting those GPUs free gets
   the same claim back (`repeat: true`), so a restarted agent does not launch twice.

An agent can read its host's record with `hosts_list`: check that `hostname` matches the
machine before claiming, and take paths from `settings`. `host_heartbeat` with the agent's
version and the GPUs it sees free shows on the host's card, so a stopped agent is noticed.

A minimal agent in Python:

```python
import json, os, socket, subprocess, time, urllib.request

URL = os.environ.get("RANDL_URL", "http://127.0.0.1:8742")
KEY = os.environ.get("RANDL_API_KEY")
PROJECT, HOST = "team/navigation", "gpu-a"

def tool(name, args):
    headers = {"content-type": "application/json"}
    if KEY:
        headers["authorization"] = "Bearer " + KEY
    request = urllib.request.Request(f"{URL}/api/tools/{name}", json.dumps(args).encode(), headers)
    with urllib.request.urlopen(request) as response:
        return json.load(response)

def free_gpus():
    out = subprocess.run(
        ["nvidia-smi", "--query-gpu=index,memory.used", "--format=csv,noheader,nounits"],
        capture_output=True, text=True, check=True).stdout
    return [int(index) for index, used in (line.split(", ") for line in out.splitlines()) if int(used) < 500]

me = next(host for host in tool("hosts_list", {})["hosts"] if host["name"] == HOST)
assert me["hostname"] in ("", socket.gethostname()), "this is not " + HOST
python = me["settings"].get("python", "python")

while True:
    tool("host_heartbeat", {"host": HOST, "version": "agent 1", "free_gpus": free_gpus()})
    claim = tool("plan_claim", {"project": PROJECT, "host": HOST, "free_gpus": free_gpus(), "by": HOST + "-agent"})
    if claim["status"] == "claimed" and not claim.get("repeat"):
        plan = claim["plan"]
        path = f"configs/{plan['id']}.yaml"
        with open(path, "w") as file:
            file.write(plan["config_yaml"] or "")
        env = {**os.environ, "CUDA_DEVICE_ORDER": "PCI_BUS_ID",
               "CUDA_VISIBLE_DEVICES": ",".join(map(str, claim["gpu_ids"]))}
        # train.py logs {"lineage": {"plan": ..., "study": ..., "compute": ...}} when it starts.
        command = [python, "train.py", "--config", path, "--plan", plan["id"]]
        if plan.get("study"):
            command += ["--study", plan["study"]]
        subprocess.Popen(command, env=env)
    time.sleep(60)
```

Try a claim without taking anything with `--dry-run`:

```sh
randl plans claim --project team/navigation --host gpu-a --free-gpus 0,1,3 --by gpu-a-agent --dry-run
```

### Releasing and cancelling

| To                                      | Do                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------ |
| Release a claim whose run never started | Set the plan back to planned: `randl plans save … --json '{"status": "planned"}'`          |
| Let a stuck claim go                    | Nothing: a claim lapses after 30 minutes without its run logging, and the plan waits again |
| Cancel a plan, keeping it in history    | `randl plans save … --json '{"status": "cancelled"}'`                                      |
| Remove a plan entirely                  | `randl plans delete --project team/navigation --id v6 --by me`                             |

A claimed plan's GPUs are released when its run ends, when the claim lapses, or when the plan
is set back to planned.

### Plan status

| Status      | Set by                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------- |
| `planned`   | You, when saving; waiting in the queue                                                        |
| `started`   | randl, when an agent claims it or a run logs `lineage.plan` equal to its ID (or has its name) |
| `done`      | randl, when its run finishes                                                                  |
| `stopped`   | randl, when its run is stopped, crashes or fails                                              |
| `cancelled` | You                                                                                           |

### Resume plans

A plan with `resume_run` continues an existing run in its own directory. It binds only to a run
that logs `lineage.plan` equal to the new plan's ID, never by name or by the old run's earlier
state, so the earlier plan keeps how it ended. The run then belongs to the studies of both
plans.

Saved without a `study` (absent or `null`), a resume plan takes the study of the run it
resumes: the `lineage.study` that run logs, else the study of the plan it logs, else that of
another plan bound to it. This happens when the plan is created or its `resume_run` changes, so
`plan_claim` hands the host agent the study to log. To keep a resume plan without a study,
save it again with `"study": null`. If a stopped run is resumed and logs new history,
it is running again (see [the stopped state](ledger.md#the-stopped-state)).

## 5. Studies

Plans are execution and GPU scheduling; what a plan investigates is its
[study](ledger.md#studies). A plan's `study` names an existing study (`LEDGER_NOT_FOUND`
otherwise), `plan_claim` returns it, and the host agent logs it as `lineage.study`, so the run
joins the study as an arm. Changing a claimed or started plan's `study` leaves its claim,
allocation, status and run as they are.

```sh
randl plans save --project team/navigation --id v6 --json '{"study": "curriculum"}' --by me
```

On the Studies page, **Queue plan** opens the plan editor for a study. While any backlog study
has everything it waits on met, the Plans page header shows **Backlog ready** with their count,
linking to the Studies page's backlog.

## 6. The recipe

The Plans page also shows the best recipe and its history. See
[Experiment ledger](ledger.md#best-recipe).
