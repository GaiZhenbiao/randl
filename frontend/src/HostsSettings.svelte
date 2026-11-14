<script lang="ts">
  // The server's hosts (docs/guides/planning.md "Hosts, GPUs and connectors"): each host's
  // name, hostname and agent settings, a project's GPUs on it, and its connector, the SSH
  // tunnel this server keeps up to it, with its state now. From the Plans page it edits that
  // project's GPUs; from App settings, the GPUs of a project chosen here.
  import { onMount } from 'svelte';
  import {
    Button,
    Checkbox,
    ComboBox,
    InlineNotification,
    Modal,
    NumberInput,
    Select,
    SelectItem,
    Tag,
    TextInput,
  } from 'carbon-components-svelte';
  import Add from 'carbon-icons-svelte/lib/Add.svelte';
  import TrashCan from 'carbon-icons-svelte/lib/TrashCan.svelte';
  import Renew from 'carbon-icons-svelte/lib/Renew.svelte';
  import ChevronDown from 'carbon-icons-svelte/lib/ChevronDown.svelte';
  import RunName from './RunName.svelte';
  import { tool, apiMessage } from './api';
  import { t, number, duration, type Message, type MessageKey } from './i18n';

  let {
    project = '',
    projects = [],
    onChanged = () => {},
  }: {
    /** The project whose GPUs are shown; empty: chosen here from `projects`. */
    project?: string;
    projects?: string[];
    /** After a change to hosts or GPUs (the Plans page reloads its inventory). */
    onChanged?: () => void;
  } = $props();

  type Status = 'off' | 'stopped' | 'connecting' | 'up' | 'failing';
  type Problem = 'port_in_use' | 'check_failed' | 'check_unavailable' | 'ssh_exited';
  type ConnectorState = {
    status: Status;
    since: number | null;
    pid?: number | null;
    last_ok?: number | null;
    failures?: number;
    restarts?: number;
    next_attempt?: number | null;
    problem?: Problem | null;
    error?: string | null;
    log: { at: number; text: string }[];
  };
  type Connector = {
    host: string;
    destination: string;
    remote_bind: string;
    remote_port: number | null;
    check_seconds: number;
    failures: number;
    enabled: boolean;
    note: string;
    state: ConnectorState;
  };
  type Host = {
    name: string;
    hostname: string;
    settings: Record<string, string>;
    note: string;
    aliases: string[];
    heartbeat: { at: number; version: string; free_gpus: number[] | null; note: string } | null;
    projects: { project: string; gpus: number }[];
    connector: Connector | null;
  };
  type Gpu = {
    gpu: number;
    model: string;
    memory_gb: number | null;
    allowed: boolean;
    note: string;
    holder: { plan: string | null; name: string; run: string | null; state: string } | null;
  };

  const hostPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    destinationPattern = /^[A-Za-z0-9_][A-Za-z0-9._-]*(@[A-Za-z0-9_][A-Za-z0-9._-]*)?$/,
    bindPattern = /^(localhost|[0-9.]+|[0-9A-Fa-f:]+)$/;
  const statusLabels: Record<Status, MessageKey> = {
    off: 'hosts.connector.status.off',
    stopped: 'hosts.connector.status.stopped',
    connecting: 'hosts.connector.status.connecting',
    up: 'hosts.connector.status.up',
    failing: 'hosts.connector.status.failing',
  };
  const problemLabels: Record<Problem, MessageKey> = {
    port_in_use: 'hosts.connector.problem.portInUse',
    check_failed: 'hosts.connector.problem.checkFailed',
    check_unavailable: 'hosts.connector.problem.checkUnavailable',
    ssh_exited: 'hosts.connector.problem.sshExited',
  };
  const statusTags: Record<Status, 'green' | 'blue' | 'red' | 'gray' | 'cool-gray'> = {
    off: 'cool-gray',
    stopped: 'gray',
    connecting: 'blue',
    up: 'green',
    failing: 'red',
  };

  let hosts = $state<Host[] | null>(null),
    running = $state(true),
    chosenProject = $state(''),
    gpus = $state<Record<string, Gpu[]>>({}),
    open = $state<string | null>(null),
    error = $state<Message>(''),
    busy = $state(false),
    now = $state(Date.now() / 1000),
    newHost = $state(''),
    newHostError = $state<Message>('');
  let gpuProject = $derived(project || chosenProject);
  $effect(() => {
    if (!project && !chosenProject && projects.length) chosenProject = projects[0];
  });

  async function load() {
    try {
      const result = await tool('hosts_list', {});
      hosts = result.hosts;
      running = result.connectors_running;
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
  async function loadGpus() {
    const which = gpuProject;
    if (!which) return (gpus = {});
    try {
      const result = await tool('gpus_list', { project: which });
      if (which === gpuProject)
        gpus = Object.fromEntries(
          result.hosts.map((host: { host: string; gpus: Gpu[] }) => [host.host, host.gpus]),
        );
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
  $effect(() => {
    void gpuProject;
    loadGpus();
  });
  // Connector states change on their own: read them again every few seconds.
  onMount(() => {
    load();
    const timer = setInterval(() => {
      now = Date.now() / 1000;
      if (document.visibilityState === 'visible') load();
    }, 5000);
    return () => clearInterval(timer);
  });
  /** Runs a change, then reads hosts and GPUs again; false when it failed. */
  async function change(action: () => Promise<unknown>) {
    busy = true;
    error = '';
    try {
      await action();
      await Promise.all([load(), loadGpus()]);
      onChanged();
      return true;
    } catch (reason) {
      error = apiMessage(reason);
      return false;
    } finally {
      busy = false;
    }
  }
  const ago = (at: number) => $duration(Math.max(0, now - at));

  async function addHost() {
    const name = newHost.trim();
    newHostError = hostPattern.test(name) ? '' : 'hosts.errors.nameInvalid';
    if (newHostError) return;
    if (await change(() => tool('host_save', { host: name }))) {
      newHost = '';
      edit(name);
    }
  }

  // The host being edited: its fields, settings rows, GPU edits and connector form.
  type Draft = {
    name: string;
    hostname: string;
    note: string;
    settings: { key: string; value: string }[];
  };
  type ConnectorDraft = {
    destination: string;
    remote_bind: string;
    remote_port: number | null;
    check_seconds: number;
    failures: number;
  };
  let draft = $state<Draft | null>(null),
    connectorDraft = $state<ConnectorDraft | null>(null),
    gpuEdits = $state<Record<number, Omit<Gpu, 'gpu' | 'holder'>>>({}),
    addIds = $state(''),
    addModel = $state(''),
    addMemory = $state<number | null>(null),
    removing = $state<Host | null>(null);
  function edit(name: string | null) {
    open = open === name ? null : name;
    const host = hosts?.find((item) => item.name === open);
    draft = host
      ? {
          name: host.name,
          hostname: host.hostname,
          note: host.note,
          settings: Object.entries(host.settings).map(([key, value]) => ({ key, value })),
        }
      : null;
    const connector = host?.connector;
    connectorDraft = host
      ? {
          destination: connector?.destination ?? '',
          remote_bind: connector?.remote_bind ?? '127.0.0.1',
          remote_port: connector?.remote_port ?? null,
          check_seconds: connector?.check_seconds ?? 40,
          failures: connector?.failures ?? 3,
        }
      : null;
    gpuEdits = {};
    addIds = '';
    addMemory = null;
    addModel = '';
  }
  let current = $derived(hosts?.find((host) => host.name === open) ?? null);
  let settingsProblem = $derived.by((): Message => {
    if (!draft) return '';
    const keys = draft.settings.map((row) => row.key.trim());
    if (keys.some((key) => !key)) return 'hosts.settings.keyRequired';
    return new Set(keys).size === keys.length ? '' : 'hosts.settings.duplicate';
  });
  let nameProblem = $derived<Message>(
    draft && !hostPattern.test(draft.name.trim()) ? 'hosts.errors.nameInvalid' : '',
  );
  let hostChanged = $derived.by(() => {
    if (!draft || !current) return false;
    return (
      draft.name.trim() !== current.name ||
      draft.hostname !== current.hostname ||
      draft.note !== current.note ||
      JSON.stringify(
        Object.fromEntries(draft.settings.map((row) => [row.key.trim(), row.value])),
      ) !== JSON.stringify(current.settings)
    );
  });
  async function saveHost() {
    if (!draft || !current || settingsProblem || nameProblem) return;
    const name = draft.name.trim(),
      payload = {
        host: current.name,
        hostname: draft.hostname.trim(),
        note: draft.note,
        settings: Object.fromEntries(draft.settings.map((row) => [row.key.trim(), row.value])),
        ...(name !== current.name ? { rename_to: name } : {}),
      };
    if (await change(() => tool('host_save', payload))) {
      open = null;
      edit(name);
    }
  }

  // GPUs: edits in place, saved together; removal one at a time; a range added at once.
  const gpuValue = (gpu: Gpu) => gpuEdits[gpu.gpu] ?? gpu;
  function editGpu(gpu: Gpu, field: 'model' | 'memory_gb' | 'allowed' | 'note', value: unknown) {
    const base = gpuEdits[gpu.gpu] ?? {
      model: gpu.model,
      memory_gb: gpu.memory_gb,
      allowed: gpu.allowed,
      note: gpu.note,
    };
    gpuEdits = { ...gpuEdits, [gpu.gpu]: { ...base, [field]: value } };
  }
  let changedGpus = $derived(
    (current ? (gpus[current.name] ?? []) : []).filter((gpu) => {
      const edit = gpuEdits[gpu.gpu];
      return (
        edit &&
        (edit.model !== gpu.model ||
          edit.memory_gb !== gpu.memory_gb ||
          edit.allowed !== gpu.allowed ||
          edit.note !== gpu.note)
      );
    }),
  );
  async function saveGpus() {
    if (!current) return;
    const host = current.name;
    const ok = await change(async () => {
      for (const gpu of changedGpus)
        await tool('gpus_save', {
          project: gpuProject,
          host,
          gpus: [gpu.gpu],
          ...gpuEdits[gpu.gpu],
        });
    });
    if (ok) gpuEdits = {};
  }
  function removeGpu(gpu: Gpu) {
    if (!current) return;
    const host = current.name;
    change(() => tool('gpus_delete', { project: gpuProject, host, gpus: [gpu.gpu] }));
  }
  /** GPU indices written as 0-7, 0,2,3 or a mix; null when unreadable or over 64. */
  function parseIds(text: string) {
    const ids = new Set<number>();
    for (const part of text.split(/[\s,]+/).filter(Boolean)) {
      const range = /^(\d+)(?:-(\d+))?$/.exec(part);
      if (!range) return null;
      const from = Number(range[1]),
        to = Number(range[2] ?? range[1]);
      if (to < from || to > 1023) return null;
      for (let id = from; id <= to; id++) ids.add(id);
      if (ids.size > 64) return null;
    }
    return ids.size ? [...ids].sort((a, b) => a - b) : null;
  }
  let parsedIds = $derived(parseIds(addIds));
  let models = $derived([
    ...new Set(Object.values(gpus).flatMap((list) => list.map((gpu) => gpu.model).filter(Boolean))),
  ]);
  async function addGpus() {
    if (!current || !parsedIds) return;
    const host = current.name;
    if (
      await change(() =>
        tool('gpus_save', {
          project: gpuProject,
          host,
          gpus: parsedIds,
          ...(addModel.trim() ? { model: addModel.trim() } : {}),
          ...(addMemory !== null ? { memory_gb: addMemory } : {}),
        }),
      )
    )
      addIds = '';
  }

  // The connector: saved with its fields; started, stopped and restarted from here.
  let connectorProblem = $derived.by((): Message => {
    if (!connectorDraft) return '';
    if (!destinationPattern.test(connectorDraft.destination.trim()))
      return 'hosts.errors.destinationInvalid';
    if (!bindPattern.test(connectorDraft.remote_bind.trim())) return 'hosts.errors.bindInvalid';
    return '';
  });
  let connectorChanged = $derived.by(() => {
    if (!connectorDraft || !current) return false;
    const saved = current.connector;
    if (!saved) return true;
    return (
      connectorDraft.destination.trim() !== saved.destination ||
      connectorDraft.remote_bind.trim() !== saved.remote_bind ||
      connectorDraft.remote_port !== saved.remote_port ||
      connectorDraft.check_seconds !== saved.check_seconds ||
      connectorDraft.failures !== saved.failures
    );
  });
  function saveConnector(enabled?: boolean) {
    if (!connectorDraft || !current || connectorProblem) return;
    const host = current.name,
      fields = connectorDraft;
    return change(() =>
      tool('connector_save', {
        host,
        destination: fields.destination.trim(),
        remote_bind: fields.remote_bind.trim(),
        remote_port: fields.remote_port,
        check_seconds: fields.check_seconds,
        failures: fields.failures,
        ...(enabled !== undefined ? { enabled } : {}),
      }),
    );
  }
  function setEnabled(enabled: boolean) {
    if (!current) return;
    const host = current.name;
    change(() => tool('connector_save', { host, enabled }));
  }
  function restart() {
    if (!current) return;
    const host = current.name;
    change(() => tool('connector_restart', { host }));
  }
  function removeConnector() {
    if (!current) return;
    const host = current.name;
    change(() => tool('connector_delete', { host }));
  }
  async function removeHost() {
    if (!removing) return;
    const host = removing.name;
    removing = null;
    if (await change(() => tool('host_delete', { host }))) open = null;
  }
  const gpuCount = (host: Host) => host.projects.reduce((sum, item) => sum + item.gpus, 0);
</script>

<div class="hosts-settings">
  <p class="hosts-help">{$t('hosts.help')}</p>
  {#if error}<InlineNotification
      lowContrast
      kind="error"
      title={$t('hosts.errors.failed')}
      subtitle={$t(error)}
      closeButtonDescription={$t('common.notification.close')}
      on:close={() => (error = '')}
    />{/if}
  {#if !running && hosts?.some((host) => host.connector)}<InlineNotification
      lowContrast
      hideCloseButton
      kind="info"
      title={$t('hosts.connector.offTitle')}
      subtitle={$t('hosts.connector.off')}
    />{/if}
  {#if !project && projects.length}<Select
      size="sm"
      labelText={$t('hosts.gpus.project')}
      bind:selected={chosenProject}
      >{#each projects as item (item)}<SelectItem value={item} text={item} />{/each}</Select
    >{/if}

  {#if hosts === null}<p class="lineage-muted">{$t('common.status.loading')}</p>
  {:else if !hosts.length}<p class="lineage-muted">{$t('hosts.empty')}</p>{/if}
  <ul class="host-list">
    {#each hosts ?? [] as host (host.name)}{@const list = gpus[host.name] ?? []}
      {@const state = host.connector?.state}
      <li class="host-card" class:open={open === host.name}>
        <button
          type="button"
          class="host-card-head"
          aria-expanded={open === host.name}
          aria-controls={'host-' + host.name}
          onclick={() => edit(host.name)}
        >
          <span class="host-card-title">
            <strong>{host.name}</strong>
            {#if host.hostname}<span class="host-muted">{host.hostname}</span>{/if}
          </span>
          <span class="host-card-facts">
            {#if state}<Tag size="sm" type={statusTags[state.status]}
                >{$t(statusLabels[state.status])}</Tag
              >{/if}
            <span class="host-muted"
              >{host.heartbeat
                ? $t('hosts.heartbeat.seen', { time: ago(host.heartbeat.at) }) +
                  (host.heartbeat.version ? ' · ' + host.heartbeat.version : '')
                : $t('hosts.heartbeat.none')}</span
            >
            <span class="host-muted"
              >{gpuProject
                ? $t('hosts.gpus.count', { count: $number(list.length) })
                : $t('hosts.gpus.count', { count: $number(gpuCount(host)) })}</span
            >
          </span>
          <ChevronDown class="host-card-chevron" aria-hidden="true" />
        </button>
        {#if list.length}<ol class="gpu-cells host-card-gpus" aria-hidden="true">
            {#each list as gpu (gpu.gpu)}<li
                class="gpu-cell state-{gpu.holder
                  ? gpu.holder.state === 'claimed'
                    ? 'claimed'
                    : 'running'
                  : gpu.allowed
                    ? 'free'
                    : 'reserved'}"
              >
                {gpu.gpu}
              </li>{/each}
          </ol>{/if}

        {#if open === host.name && draft && connectorDraft}<div
            class="host-card-body"
            id={'host-' + host.name}
          >
            <section aria-labelledby={'host-section-' + host.name}>
              <h3 id={'host-section-' + host.name}>{$t('hosts.section.host')}</h3>
              <div class="host-grid">
                <TextInput
                  size="sm"
                  labelText={$t('hosts.field.name')}
                  helperText={$t('hosts.field.nameHelp')}
                  invalid={!!nameProblem}
                  invalidText={$t(nameProblem)}
                  bind:value={draft.name}
                />
                <TextInput
                  size="sm"
                  labelText={$t('hosts.field.hostname')}
                  helperText={$t('hosts.field.hostnameHelp')}
                  bind:value={draft.hostname}
                />
              </div>
              {#if host.aliases.length}<p class="host-muted">
                  {$t('hosts.aliases', { names: host.aliases.join(', ') })}
                </p>{/if}
              <TextInput size="sm" labelText={$t('hosts.field.note')} bind:value={draft.note} />
              <fieldset class="host-settings">
                <legend class="bx--label">{$t('hosts.settings.title')}</legend>
                <p class="host-muted">{$t('hosts.settings.help')}</p>
                {#each draft.settings as row, index (index)}<div class="host-setting-row">
                    <TextInput
                      size="sm"
                      labelText={$t('hosts.settings.key')}
                      hideLabel={index > 0}
                      placeholder="python"
                      bind:value={row.key}
                    />
                    <TextInput
                      size="sm"
                      labelText={$t('hosts.settings.value')}
                      hideLabel={index > 0}
                      placeholder="/opt/venv/bin/python"
                      bind:value={row.value}
                    />
                    <Button
                      kind="ghost"
                      size="small"
                      icon={TrashCan}
                      iconDescription={$t('hosts.settings.remove', { key: row.key || '…' })}
                      tooltipAlignment="end"
                      on:click={() => draft!.settings.splice(index, 1)}
                    />
                  </div>{/each}
                {#if settingsProblem}<p class="host-problem">{$t(settingsProblem)}</p>{/if}
                <Button
                  kind="ghost"
                  size="small"
                  icon={Add}
                  on:click={() => draft!.settings.push({ key: '', value: '' })}
                  >{$t('hosts.settings.add')}</Button
                >
              </fieldset>
              <div class="host-actions">
                <Button
                  size="small"
                  disabled={busy || !hostChanged || !!settingsProblem || !!nameProblem}
                  on:click={saveHost}>{$t('hosts.save')}</Button
                >
              </div>
            </section>

            <section aria-labelledby={'host-gpus-' + host.name}>
              <h3 id={'host-gpus-' + host.name}>
                {gpuProject
                  ? $t('hosts.section.gpus', { project: gpuProject })
                  : $t('hosts.section.gpusNoProject')}
              </h3>
              {#if !gpuProject}<p class="host-muted">
                  {$t('hosts.gpus.noProject')}
                </p>{:else}
                {#if list.length}<ol class="host-gpu-list">
                    <li class="host-gpu-row host-gpu-heads" aria-hidden="true">
                      <span>{$t('hosts.gpus.index')}</span><span>{$t('hosts.gpus.model')}</span
                      ><span>{$t('hosts.gpus.memory')}</span><span>{$t('hosts.gpus.forPlans')}</span
                      ><span></span>
                    </li>
                    {#each list as gpu (gpu.gpu)}{@const value = gpuValue(gpu)}
                      <li class="host-gpu-row">
                        <span class="host-gpu-index">{gpu.gpu}</span>
                        <TextInput
                          size="sm"
                          hideLabel
                          labelText={$t('hosts.gpus.modelOf', { index: gpu.gpu })}
                          value={value.model}
                          on:input={(event) => editGpu(gpu, 'model', event.detail ?? '')}
                        />
                        <NumberInput
                          size="sm"
                          hideLabel
                          hideSteppers
                          allowEmpty
                          min={0}
                          labelText={$t('hosts.gpus.memoryOf', { index: gpu.gpu })}
                          value={value.memory_gb}
                          on:input={(event) => editGpu(gpu, 'memory_gb', event.detail ?? null)}
                        />
                        <Checkbox
                          hideLabel
                          labelText={$t('hosts.gpus.forPlansOf', { index: gpu.gpu })}
                          checked={value.allowed}
                          on:check={(event) => editGpu(gpu, 'allowed', event.detail)}
                        />
                        <Button
                          kind="ghost"
                          size="small"
                          icon={TrashCan}
                          disabled={busy || !!gpu.holder}
                          iconDescription={gpu.holder
                            ? $t('hosts.gpus.held', { name: gpu.holder.name })
                            : $t('hosts.gpus.remove', { index: gpu.gpu })}
                          tooltipAlignment="end"
                          on:click={() => removeGpu(gpu)}
                        />
                        <span class="host-gpu-holder"
                          >{#if gpu.holder?.run}<span class="host-muted"
                              >{$t('hosts.gpus.holder')}</span
                            ><RunName
                              id={gpu.holder.run}
                              name={gpu.holder.name}
                            />{:else if gpu.holder}<span class="host-muted"
                              >{$t('hosts.gpus.claimed', { name: gpu.holder.name })}</span
                            >{/if}</span
                        >
                        <span class="host-gpu-note"
                          ><TextInput
                            size="sm"
                            hideLabel
                            labelText={$t('hosts.gpus.noteOf', { index: gpu.gpu })}
                            placeholder={$t('hosts.gpus.note')}
                            value={value.note}
                            on:input={(event) => editGpu(gpu, 'note', event.detail ?? '')}
                          /></span
                        >
                      </li>{/each}
                  </ol>
                  <div class="host-actions">
                    <Button
                      size="small"
                      kind="secondary"
                      disabled={busy || !changedGpus.length}
                      on:click={saveGpus}
                      >{changedGpus.length
                        ? $t('hosts.gpus.save', { count: $number(changedGpus.length) })
                        : $t('hosts.gpus.saveNone')}</Button
                    >
                  </div>
                {:else}<p class="host-muted">{$t('hosts.gpus.none')}</p>{/if}
                <fieldset class="host-gpu-add">
                  <legend class="bx--label">{$t('hosts.gpus.add.title')}</legend>
                  <div class="host-grid host-grid-3">
                    <TextInput
                      size="sm"
                      labelText={$t('hosts.gpus.add.ids')}
                      helperText={$t('hosts.gpus.add.idsHelp')}
                      placeholder="0-7"
                      invalid={!!addIds.trim() && !parsedIds}
                      invalidText={$t('hosts.gpus.add.idsInvalid')}
                      bind:value={addIds}
                    />
                    <ComboBox
                      size="sm"
                      labelText={$t('hosts.gpus.model')}
                      placeholder="RTX 4090"
                      allowCustomValue
                      items={models.map((model) => ({ id: model, text: model }))}
                      bind:value={addModel}
                    />
                    <NumberInput
                      size="sm"
                      hideSteppers
                      allowEmpty
                      min={0}
                      labelText={$t('hosts.gpus.memory')}
                      bind:value={addMemory}
                    />
                  </div>
                  <div class="host-actions">
                    <Button
                      size="small"
                      kind="tertiary"
                      icon={Add}
                      disabled={busy || !parsedIds}
                      on:click={addGpus}
                      >{parsedIds
                        ? $t('hosts.gpus.add.button', { count: $number(parsedIds.length) })
                        : $t('hosts.gpus.add.title')}</Button
                    >
                  </div>
                </fieldset>
              {/if}
            </section>

            <section aria-labelledby={'host-connector-' + host.name}>
              <h3 id={'host-connector-' + host.name}>{$t('hosts.section.connector')}</h3>
              {#if host.connector && state}<div class="connector-state" aria-live="polite">
                  <Tag size="sm" type={statusTags[state.status]}
                    >{$t(statusLabels[state.status])}</Tag
                  >
                  <span
                    >{state.last_ok
                      ? $t('hosts.connector.lastOk', { time: ago(state.last_ok) })
                      : $t('hosts.connector.neverOk')}</span
                  >
                  {#if state.failures}<span
                      >{$t('hosts.connector.failuresNow', {
                        count: $number(state.failures),
                      })}</span
                    >{/if}
                  {#if state.restarts}<span
                      >{$t('hosts.connector.restarts', { count: $number(state.restarts) })}</span
                    >{/if}
                  {#if state.next_attempt && state.next_attempt > now}<span
                      >{$t('hosts.connector.nextAttempt', {
                        time: $duration(Math.max(0, state.next_attempt - now)),
                      })}</span
                    >{/if}
                </div>
                {#if state.problem}<p class="host-problem">
                    {$t(problemLabels[state.problem])}
                  </p>{/if}
                {#if state.error && state.status !== 'up'}<p class="host-muted">
                    {$t('hosts.connector.error', { error: state.error })}
                  </p>{/if}
                <div class="host-actions">
                  {#if host.connector.enabled}<Button
                      size="small"
                      kind="secondary"
                      disabled={busy}
                      on:click={() => setEnabled(false)}>{$t('hosts.connector.stop')}</Button
                    ><Button
                      size="small"
                      kind="tertiary"
                      icon={Renew}
                      disabled={busy || !running}
                      on:click={restart}>{$t('hosts.connector.restart')}</Button
                    >{:else}<Button
                      size="small"
                      kind="secondary"
                      disabled={busy}
                      on:click={() => setEnabled(true)}>{$t('hosts.connector.start')}</Button
                    >{/if}
                </div>
                <details class="connector-log">
                  <summary>{$t('hosts.connector.log')}</summary>
                  {#if state.log.length}<ol>
                      {#each state.log.slice(-20) as line, index (index)}<li>
                          <time>{new Date(line.at * 1000).toLocaleTimeString()}</time>
                          {line.text}
                        </li>{/each}
                    </ol>{:else}<p class="host-muted">{$t('hosts.connector.logEmpty')}</p>{/if}
                </details>
              {:else}<p class="host-muted">{$t('hosts.connector.none')}</p>{/if}
              <div class="host-grid">
                <TextInput
                  size="sm"
                  labelText={$t('hosts.connector.destination')}
                  helperText={$t('hosts.connector.destinationHelp')}
                  placeholder="user@gpu-a"
                  invalid={!!connectorDraft.destination.trim() &&
                    connectorProblem === 'hosts.errors.destinationInvalid'}
                  invalidText={$t('hosts.errors.destinationInvalid')}
                  bind:value={connectorDraft.destination}
                />
                <NumberInput
                  size="sm"
                  hideSteppers
                  allowEmpty
                  min={1}
                  max={65535}
                  labelText={$t('hosts.connector.remotePort')}
                  helperText={$t('hosts.connector.remotePortHelp')}
                  bind:value={connectorDraft.remote_port}
                />
              </div>
              <details
                class="connector-advanced"
                open={connectorProblem === 'hosts.errors.bindInvalid'}
              >
                <summary>{$t('hosts.connector.advanced')}</summary>
                <div class="host-grid">
                  <TextInput
                    size="sm"
                    labelText={$t('hosts.connector.remoteBind')}
                    invalid={connectorProblem === 'hosts.errors.bindInvalid'}
                    invalidText={$t('hosts.errors.bindInvalid')}
                    bind:value={connectorDraft.remote_bind}
                  />
                  <NumberInput
                    size="sm"
                    min={10}
                    max={3600}
                    labelText={$t('hosts.connector.checkSeconds')}
                    bind:value={connectorDraft.check_seconds}
                  />
                  <NumberInput
                    size="sm"
                    min={1}
                    max={20}
                    labelText={$t('hosts.connector.failures')}
                    helperText={$t('hosts.connector.failuresHelp')}
                    bind:value={connectorDraft.failures}
                  />
                </div>
              </details>
              <p class="host-muted">{$t('hosts.connector.security')}</p>
              <div class="host-actions">
                <Button
                  size="small"
                  disabled={busy || !connectorChanged || !!connectorProblem}
                  on:click={() => saveConnector(host.connector ? undefined : true)}
                  >{host.connector
                    ? $t('hosts.connector.save')
                    : $t('hosts.connector.create')}</Button
                >
                {#if host.connector}<Button
                    size="small"
                    kind="danger-ghost"
                    disabled={busy}
                    on:click={removeConnector}>{$t('hosts.connector.delete')}</Button
                  >{/if}
              </div>
            </section>

            <div class="host-actions host-delete">
              <Button size="small" kind="danger-tertiary" on:click={() => (removing = host)}
                >{$t('hosts.delete.button')}</Button
              >
            </div>
          </div>{/if}
      </li>{/each}
  </ul>

  <form
    class="host-add"
    onsubmit={(event) => {
      event.preventDefault();
      addHost();
    }}
  >
    <TextInput
      size="sm"
      labelText={$t('hosts.add.label')}
      helperText={$t('hosts.add.help')}
      placeholder="gpu-a"
      invalid={!!newHostError}
      invalidText={$t(newHostError)}
      bind:value={newHost}
    />
    <Button size="small" type="submit" icon={Add} disabled={busy || !newHost.trim()}
      >{$t('hosts.add.button')}</Button
    >
  </form>
</div>

<Modal
  danger
  size="xs"
  open={!!removing}
  modalHeading={removing ? $t('hosts.delete.title', { host: removing.name }) : ''}
  primaryButtonText={$t('hosts.delete.confirm')}
  secondaryButtonText={$t('common.action.cancel')}
  on:click:button--secondary={() => (removing = null)}
  on:close={() => (removing = null)}
  on:submit={removeHost}
  >{#if removing}<p>
      {$t('hosts.delete.body', { count: $number(gpuCount(removing)) })}
    </p>{/if}</Modal
>
