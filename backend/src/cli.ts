#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve, join, dirname, basename } from 'node:path';
import { promises as fs, openAsBlob, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { contained } from './plugins.js';
const usage = `randl — rewards and losses\n\nrandl serve [--port 8742] [--data-dir .data] [--pi-agent-dir DIR] [--frontend-dir DIR] [--host 127.0.0.1] [--run-timeout 600] [--public-url https://randl.example.com] [--entity local] [--connectors]\n  --entity (or RANDL_ENTITY) is the W&B entity the SDK uses when wandb.init() names none.\n  --connectors keeps enabled connectors' SSH tunnels up; leave it off for a server on a copy of the data.\nrandl status\nrandl runs [--project entity/project]\nrandl runs show --id entity/project/run\nrandl runs delete|restore|stop|add-tags|remove-tags --ids run1,run2 [--tags tag1,tag2]\nrandl runs update-meta --id entity/project/run [--config JSON | --config-file PATH|-] [--merge JSON | --merge-file PATH|-] [--tags a,b] [--add-tags a,b] [--remove-tags a,b] [--summary JSON] [--notes TEXT] [--by NAME]\n  --config replaces top-level config keys (null removes one); --merge deep-merges objects into them; --summary sets summary keys. State, history and files are untouched.\nrandl runs set-state --id entity/project/run --state stopped|finished|failed|crashed [--reason TEXT] [--by NAME] [--dry-run]\n  Marks a run that has ended as stopped on purpose (or back); a running run is refused.\nrandl runs rename-metrics --id entity/project/run --rename old=new[,old2=new2] [--combine] [--dry-run] [--by NAME]\nrandl runs rename-metrics --undo ID\n  Renames metric keys in history, summary and the metric index; --combine merges into existing keys. Prints undo IDs.\nrandl runs write-history --id entity/project/run --rows JSON | --rows-file PATH|- [--replace] [--dry-run] [--by NAME]\n  Rows are [{\"match\": {\"update\": 473000}, \"values\": {\"metric\": 0.7}}] or use \"step\"; each merges into one history record.\nrandl projects list|show|create|rename|describe|archive|restore|delete --id entity/project [--name Name] [--description TEXT | --description-file PATH|-] [--confirm Name]\nrandl views list|get|create|rename|delete [--id ID] [--name Name] [--project entity/project]\nrandl panels add|update|remove --view ID [--id PANEL_ID] [--plugin line] [--metric loss] [--metrics loss,reward] [--expressions JSON]\n  --expressions takes a JSON array of computed metrics, e.g. '[{"name":"Rate","expression":"\${hits} / \${total}"}]'; [] or null on update removes them.\nrandl select --view ID [--visible run1,run2 | --visible-file PATH] [--solo run1,run2 | --solo-file PATH]\n  Files contain a JSON array of run IDs; use - to read one array from standard input. Up to 100,000 unique IDs per selection.\nrandl plugins list|install|update|enable|disable|remove [--source PATH_OR_GITHUB_URL] [--id ID]\nrandl artifacts list|show|log|download|alias [--id ID] [--path PATH] [--name NAME] [--project entity/project] [--type dataset] [--alias latest] [--output DIR]\nrandl areas get|set --project entity/project [--areas 'A,B,C'] [--rename old=new] [--by NAME] [--dry-run]\n  The project's areas, which studies and claims are filed under; --rename renames one everywhere. An area name holding , or = needs randl tool project_areas_update --json.\nrandl studies list|get|save|attach|detach|delete --project entity/project [--id ID] [--status backlog|active|parked|concluded] [--area A] [--run RUN] [--sort updated|created [--order desc|asc]] [--title T] [--priority high|medium|low] [--outcome adopted|ruled_out|inconclusive] [--baseline RUN] [--metrics a,b] [--runs r1,r2] [--note TEXT] [--notes TEXT | --notes-file PATH|-] [--summary TEXT | --summary-file PATH|-] [--json '{\"hypothesis\":\"…\",\"waits_on\":[{\"kind\":\"run\",\"id\":\"…\"}],\"metric_options\":{\"eval/return\":{\"goal\":\"max\"}}}'] [--version N] [--by NAME] [--dry-run]\n  attach and detach add or remove --runs (full run IDs) with an optional --note; list --run lists the studies a run belongs to; list --sort orders by last change or creation, newest first unless --order asc. --summary is the current takeaway; panels and metric_options go in --json.\nrandl studies panel save|remove --project entity/project --id STUDY [--panel-json '{\"id\":\"return\",\"plugin\":\"line\",\"metric\":\"eval/return\"}' | --panel-file PATH|-] [--panel-id ID] [--position N] [--by NAME] [--dry-run]\n  save inserts or replaces a report chart by its id (--panel-id sets it), in its place or at --position (0-based); remove takes --panel-id.\nrandl knowledge list|get|save|supersede|delete --project entity/project [--id ID] [--new-id ID] [--validity current|superseded|historical|all] [--area A] [--status established|ruled_out] [--run RUN] [--study ID] [--sort updated|created [--order desc|asc]] [--title T] [--body TEXT | --body-file PATH|-] [--cite RUN[@UPDATE],…] [--superseded-by ID] [--recipe-run RUN] [--json '{…}'] [--version N] [--by NAME] [--dry-run]\n  Claims: what was established or ruled out. list shows every validity unless --validity names one (all is the default); --sort orders it by last change or creation, newest first unless --order asc. supersede replaces --id (at --version, when given) with --new-id (created from --title and --body unless it exists).\nrandl knowledge panel save|remove --project entity/project --id CLAIM [--panel-json '{…}' | --panel-file PATH|-] [--panel-id ID] [--position N] [--by NAME] [--dry-run]\n  A claim's charts, as randl studies panel.\nrandl recipe get|set --project entity/project [--run RUN --reason TEXT [--since DATE]] [--by NAME]\nrandl plans list|save|delete --project entity/project [--id ID] [--name NAME] [--json '{\"resources\":{\"gpus\":2,\"min_memory_gb\":48},\"queue\":1,\"resume_run\":\"…\",\"study\":\"ID\"}'] [--config-yaml-file PATH|-] [--by NAME]\nrandl plans derive --project entity/project [--id ID] [--config-yaml-file PATH|-] [--json '{\"baseline\":\"RUN\",\"resources\":{\"gpus\":2}}']\n  derive prints what randl reads from a plan's config: starts_from, updates, the config changes against its baseline and an estimate at the measured pace.\nrandl plans queue --project entity/project\nrandl plans claim --project entity/project --host HOST --free-gpus 3,4,5 --by AGENT [--dry-run]\n  claim gives the first waiting plan whose GPU request fits the host's free GPUs those GPUs, and prints it with gpu_ids (config_yaml verbatim), or plan null.\nrandl plans move --project entity/project --id ID [--before ID | --after ID] [--by NAME]\nrandl gpus list|save|delete --project entity/project [--host HOST --gpus 0,1,2 [--model 'RTX 4090'] [--memory-gb 24] [--reserved | --allowed] [--note TEXT] [--replace]] [--by NAME]\n  The project's GPU inventory; --reserved lists GPUs that are never allocated.\nrandl hosts list|save|delete|heartbeat [--host HOST] [--rename-to NAME] [--hostname NAME] [--note TEXT] [--json '{\"settings\":{\"python\":\"/opt/venv/bin/python\"}}'] [--version V --free-gpus 0,1] [--by NAME] [--dry-run]\n  The server's hosts: the name the machine reports, settings for its agent; --rename-to keeps the old name as an alias.\nrandl connectors list|save|delete|restart [--host HOST] [--destination ALIAS|user@host] [--enable | --disable] [--note TEXT] [--json '{\"remote_port\":8742,\"check_seconds\":40,\"failures\":3}'] [--by NAME]\n  A host's SSH reverse tunnel to this server, kept up by a server started with --connectors.\nrandl journal list|add [--run RUN | --project entity/project] [--text TEXT] [--update N] [--time DATE] [--key KEY] [--by NAME]\nrandl tools\nrandl tool NAME --json '{"arguments":"value"}'\nrandl agent 'Manage my workspace' [--session ID] [--confirm-delete-project entity/project]\n\nGlobal: --url http://127.0.0.1:8742. Outputs JSON. Plugin enable runs trusted frontend code.\n`;
export async function main(argv = process.argv.slice(2)) {
  const { values: v, positionals: p } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      port: { type: 'string' },
      host: { type: 'string' },
      'public-url': { type: 'string' },
      'data-dir': { type: 'string' },
      'pi-agent-dir':{type:'string'},
      'frontend-dir': { type: 'string' },
      'run-timeout': {type:'string'},
      entity: { type: 'string' },
      url: { type: 'string' },
      project: { type: 'string' },
      description: {type:'string'},
      'description-file': {type:'string'},
      config: { type: 'string' },
      'config-file': { type: 'string' },
      merge: { type: 'string' },
      'merge-file': { type: 'string' },
      'add-tags': { type: 'string' },
      'remove-tags': { type: 'string' },
      notes: { type: 'string' },
      by: { type: 'string' },
      summary: { type: 'string' },
      rename: { type: 'string' },
      combine: { type: 'boolean' },
      undo: { type: 'string' },
      rows: { type: 'string' },
      'rows-file': { type: 'string' },
      replace: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      area: { type: 'string' },
      areas: { type: 'string' },
      outcome: { type: 'string' },
      baseline: { type: 'string' },
      runs: { type: 'string' },
      'notes-file': { type: 'string' },
      'summary-file': { type: 'string' },
      'panel-json': { type: 'string' },
      'panel-file': { type: 'string' },
      'panel-id': { type: 'string' },
      position: { type: 'string' },
      'new-id': { type: 'string' },
      validity: { type: 'string' },
      sort: { type: 'string' },
      order: { type: 'string' },
      study: { type: 'string' },
      'superseded-by': { type: 'string' },
      'recipe-run': { type: 'string' },
      title: { type: 'string' },
      body: { type: 'string' },
      'body-file': { type: 'string' },
      status: { type: 'string' },
      cite: { type: 'string' },
      run: { type: 'string' },
      reason: { type: 'string' },
      state: { type: 'string' },
      slot: { type: 'string' },
      'config-yaml-file': { type: 'string' },
      before: { type: 'string' },
      priority: { type: 'string' },
      plan: { type: 'string' },
      'free-gpus': { type: 'string' },
      gpus: { type: 'string' },
      note: { type: 'string' },
      'memory-gb': { type: 'string' },
      model: { type: 'string' },
      reserved: { type: 'boolean' },
      allowed: { type: 'boolean' },
      after: { type: 'string' },
      since: { type: 'string' },
      text: { type: 'string' },
      time: { type: 'string' },
      update: { type: 'string' },
      key: { type: 'string' },
      confirm: {type:'string'},
      'confirm-delete-project': {type:'string',multiple:true},
      name: { type: 'string' },
      id: { type: 'string' },
      view: { type: 'string' },
      plugin: { type: 'string' },
      metric: { type: 'string' },
      metrics: { type: 'string' },
      expressions: { type: 'string' },
      visible: { type: 'string' },
      solo: { type: 'string' },
      'visible-file': { type: 'string' },
      'solo-file': { type: 'string' },
      ids: { type: 'string' },
      tags: { type: 'string' },
      source: { type: 'string' },
      json: { type: 'string' },
      session: { type: 'string' },
      path: { type: 'string' },
      type: { type: 'string' },
      alias: { type: 'string' },
      output: { type: 'string' },
      connectors: { type: 'boolean' },
      'rename-to': { type: 'string' },
      hostname: { type: 'string' },
      destination: { type: 'string' },
      version: { type: 'string' },
      enable: { type: 'boolean' },
      disable: { type: 'boolean' },
    },
  });
  if (v.help || !p.length) {
    console.log(usage);
    return;
  }
  const base = v.url || process.env.RANDL_URL || 'http://127.0.0.1:8742';
  const request = async (path: string, body?: any, method?: string) => {
    const r = await fetch(base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(process.env.RANDL_API_KEY
          ? { Authorization: 'Bearer ' + process.env.RANDL_API_KEY }
          : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = (await r.json()) as any;
    if (!r.ok) throw Error(result.error || JSON.stringify(result));
    return result;
  };
  const tool = (name: string, args: any) => request('/api/tools/' + name, args);
  const required = (key: keyof typeof v) => {
    const value = v[key];
    if (typeof value !== 'string' || !value) throw Error('--' + key + ' is required');
    return value;
  };
  const csv = (value: string | undefined) => (value ? value.split(',').filter(Boolean) : []);
  const output = (value: any) => console.log(JSON.stringify(value, null, 2));
  const [command, action] = p;
  if (
    command === 'runs' &&
    ['delete', 'restore', 'stop', 'add-tags', 'remove-tags'].includes(action)
  ) {
    output(
      await tool('runs_update', {
        ids: csv(required('ids')),
        action,
        ...(v.tags ? { tags: csv(v.tags) } : {}),
      }),
    );
    return;
  }
  if (command === 'serve') {
    const { createServer } = await import('./server.js');
    const port = Number(v.port || 8742);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid port');
    const { app } = await createServer(resolve(v['data-dir'] || '.data'), {
      port,
      piAgentDir:v['pi-agent-dir'],
      frontend: v['frontend-dir'],
      runTimeoutSeconds:v['run-timeout']===undefined?undefined:Number(v['run-timeout']),
      entity: v.entity || process.env.RANDL_ENTITY,
      host: v.host || '127.0.0.1',
      publicUrl: v['public-url'] || process.env.RANDL_PUBLIC_URL,
      apiKey: process.env.RANDL_API_KEY,
      connectors: !!v.connectors,
    });
    try {
      await app.listen({ host: v.host || '127.0.0.1', port });
    } catch (error) {
      await app.close();
      throw error;
    }
    console.log(`randl listening at http://127.0.0.1:${port}`);
    const close = async () => {
      await app.close();
      process.exit(0);
    };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    return;
  }
  if (command === 'status') return output(await request('/api/health'));
  if(command==='runs'&&action==='show')return output(await tool('run_get',{id:required('id')}));
  if (command === 'runs' && action === 'set-state') {
    return output(
      await tool('run_state_set', {
        id: required('id'),
        state: required('state'),
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
        ...(v.by !== undefined ? { by: v.by } : {}),
        ...(v['dry-run'] ? { dryRun: true } : {}),
      }),
    );
  }
  if (command === 'runs' && action === 'update-meta') {
    // JSON from --NAME or --NAME-file (a path, or - for standard input).
    const json = async (name: 'config' | 'merge' | 'summary') => {
      const file = name === 'summary' ? undefined : v[`${name}-file`];
      if (v[name] !== undefined && file !== undefined)
        throw Error(`Use either --${name} or --${name}-file`);
      let text = v[name];
      if (file === '-') {
        text = '';
        for await (const chunk of process.stdin) text += chunk.toString();
      } else if (file) text = await fs.readFile(file, 'utf8');
      return text === undefined ? undefined : JSON.parse(text);
    };
    const change: Record<string, unknown> = { id: required('id') };
    for (const [option, field] of [
      ['config', 'config'],
      ['merge', 'configMerge'],
      ['summary', 'summary'],
    ] as const) {
      const value = await json(option);
      if (value !== undefined) change[field] = value;
    }
    for (const [option, field] of [
      ['tags', 'tags'],
      ['add-tags', 'addTags'],
      ['remove-tags', 'removeTags'],
    ] as const)
      if (v[option] !== undefined) change[field] = csv(v[option]);
    if (v.notes !== undefined) change.notes = v.notes;
    if (v.by !== undefined) change.by = v.by;
    return output(await tool('run_metadata_update', change));
  }
  if (command === 'runs' && action === 'rename-metrics') {
    if (v.undo !== undefined)
      return output(
        await tool('run_metrics_rename_undo', {
          undo: Number(v.undo),
          ...(v.by !== undefined ? { by: v.by } : {}),
        }),
      );
    const renames = csv(required('rename')).map((pair) => {
      const at = pair.indexOf('=');
      if (at < 1 || at === pair.length - 1) throw Error('Write each rename as old=new');
      return { from: pair.slice(0, at), to: pair.slice(at + 1) };
    });
    return output(
      await tool('run_metrics_rename', {
        id: required('id'),
        renames,
        ...(v.combine ? { merge: true } : {}),
        ...(v['dry-run'] ? { dryRun: true } : {}),
        ...(v.by !== undefined ? { by: v.by } : {}),
      }),
    );
  }
  if (command === 'runs' && action === 'write-history') {
    if (v.rows !== undefined && v['rows-file'] !== undefined)
      throw Error('Use either --rows or --rows-file');
    let text = v.rows;
    if (v['rows-file'] === '-') {
      text = '';
      for await (const chunk of process.stdin) text += chunk.toString();
    } else if (v['rows-file']) text = await fs.readFile(v['rows-file'], 'utf8');
    if (text === undefined) throw Error('--rows or --rows-file is required');
    return output(
      await tool('run_history_write', {
        id: required('id'),
        rows: JSON.parse(text),
        ...(v.replace ? { replace: true } : {}),
        ...(v['dry-run'] ? { dryRun: true } : {}),
        ...(v.by !== undefined ? { by: v.by } : {}),
      }),
    );
  }
  if (command === 'runs')
    return output(await tool('runs_list', v.project ? { project: v.project } : {}));
  if (command === 'tools') return output(await request('/api/tools'));
  if (command === 'tool') return output(await tool(action, JSON.parse(v.json || '{}')));
  // The experiment ledger. --json supplies any further fields of a record.
  const extra = () => JSON.parse(v.json || '{}'),
    // GPU ids typed as 3,4 or 3 4.
    gpuIds = (text: string) =>
      text
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number),
    by = v.by !== undefined ? { by: v.by } : {},
    num = (value: string | undefined) => (value === undefined ? undefined : Number(value)),
    defined = (fields: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  // Text from a flag, or from a file (- reads standard input).
  const textOf = async (inline: string | undefined, file: string | undefined) => {
    if (file === '-') {
      let text = '';
      for await (const chunk of process.stdin) text += chunk.toString();
      return text;
    }
    return file ? await fs.readFile(file, 'utf8') : inline;
  };
  const dry = v['dry-run'] ? { dryRun: true } : {};
  // The ledger commands take one of their actions, never a default.
  const ledgerActions: Record<string, string[]> = {
    areas: ['get', 'set'],
    studies: ['list', 'get', 'save', 'attach', 'detach', 'panel', 'delete'],
    knowledge: ['list', 'get', 'save', 'supersede', 'panel', 'delete'],
  };
  if (Object.hasOwn(ledgerActions, command) && !ledgerActions[command].includes(action))
    throw Error(
      `${action ? `Unknown ${command} action: ${action}` : `randl ${command} needs an action`}; use one of ${ledgerActions[command].join(', ')}`,
    );
  // A report panel of a study or claim: saved from --panel-json or --panel-file, removed by --panel-id.
  const reportPanel = async (kind: 'study' | 'claim') => {
    const panelAction = p[2];
    if (panelAction !== 'save' && panelAction !== 'remove')
      throw Error(
        `${panelAction ? `Unknown ${command} panel action: ${panelAction}` : `randl ${command} panel needs an action`}; use one of save, remove`,
      );
    const target = { project: required('project'), id: required('id') };
    if (panelAction === 'remove')
      return output(await tool(`${kind}_panel_remove`, { ...target, panel: required('panel-id'), ...by, ...dry }));
    const text = await textOf(v['panel-json'], v['panel-file']);
    if (text === undefined) throw Error('--panel-json or --panel-file is required');
    const panel = JSON.parse(text);
    if (v['panel-id'] !== undefined) panel.id = v['panel-id'];
    return output(
      await tool(`${kind}_panel_save`, {
        ...target,
        panel,
        ...defined({ position: num(v.position) }),
        ...by,
        ...dry,
      }),
    );
  };
  if (command === 'areas') {
    const id = required('project');
    if (action === 'set') {
      const rename = v.rename?.split('=');
      if (rename && rename.length !== 2) throw Error('--rename takes old=new');
      return output(
        await tool('project_areas_update', {
          id,
          ...(v.areas !== undefined
            ? { areas: v.areas.split(',').map((area) => area.trim()).filter(Boolean) }
            : {}),
          ...(rename ? { rename: { from: rename[0].trim(), to: rename[1].trim() } } : {}),
          ...by,
          ...dry,
        }),
      );
    }
    return output(await tool('project_areas_get', { id }));
  }
  if (command === 'studies') {
    if (action === 'panel') return reportPanel('study');
    const project = required('project');
    if (action === 'get') return output(await tool('study_get', { project, id: required('id') }));
    if (action === 'delete')
      return output(await tool('study_delete', { project, id: required('id'), ...by }));
    if (action === 'attach' || action === 'detach')
      return output(
        await tool('study_attach', {
          ...defined({ project, id: required('id'), runs: csv(required('runs')), note: v.note }),
          ...(action === 'detach' ? { remove: true } : {}),
          ...by,
          ...dry,
        }),
      );
    if (action === 'save')
      return output(
        await tool('study_save', {
          ...extra(),
          ...defined({
            project,
            id: required('id'),
            title: v.title,
            status: v.status,
            area: v.area,
            priority: v.priority,
            outcome: v.outcome,
            baseline: v.baseline,
            metrics: v.metrics === undefined ? undefined : csv(v.metrics),
            notes: await textOf(v.notes, v['notes-file']),
            summary: await textOf(v.summary, v['summary-file']),
            version: num(v.version),
          }),
          ...by,
          ...dry,
        }),
      );
    return output(
      await tool(
        'studies_list',
        defined({ project, status: v.status, area: v.area, run: v.run, sort: v.sort, order: v.order }),
      ),
    );
  }
  if (command === 'knowledge') {
    if (action === 'panel') return reportPanel('claim');
    const project = required('project');
    if (action === 'get') return output(await tool('claim_get', { project, id: required('id') }));
    if (action === 'delete')
      return output(await tool('claim_delete', { project, id: required('id'), ...by }));
    if (action === 'save' || action === 'supersede') {
      const citations = v.cite
        ? csv(v.cite).map((item) => {
            const [run, update] = item.split('@');
            return update === undefined ? { run } : { run, update: Number(update) };
          })
        : undefined;
      const fields = defined({
        project,
        id: required('id'),
        title: v.title,
        body: await textOf(v.body, v['body-file']),
        status: v.status,
        area: v.area,
        citations,
        study_id: v.study,
      });
      if (action === 'supersede') {
        // The replaced claim becomes superseded, so these have nothing to set.
        const unused = (['validity', 'superseded-by', 'run'] as const).filter((flag) => v[flag] !== undefined);
        if (unused.length)
          throw Error(`knowledge supersede does not take ${unused.map((flag) => '--' + flag).join(', ')}`);
        return output(
          await tool('claim_supersede', {
            ...extra(),
            ...fields,
            ...defined({ recipe_run: v['recipe-run'], version: num(v.version) }),
            new_id: required('new-id'),
            ...by,
            ...dry,
          }),
        );
      }
      if (v['new-id'] !== undefined) throw Error('knowledge save does not take --new-id; use supersede');
      return output(
        await tool('claim_save', {
          ...extra(),
          ...fields,
          ...defined({
            validity: v.validity,
            superseded_by: v['superseded-by'],
            recipe_run: v['recipe-run'],
            version: num(v.version),
          }),
          ...by,
          ...dry,
        }),
      );
    }
    return output(
      await tool(
        'knowledge_list',
        defined({
          project,
          validity: v.validity === 'all' ? undefined : v.validity,
          area: v.area,
          status: v.status,
          run: v.run,
          study: v.study,
          sort: v.sort,
          order: v.order,
        }),
      ),
    );
  }
  if (command === 'recipe') {
    const project = required('project');
    if (action === 'set')
      return output(
        await tool('recipe_set', {
          ...defined({ project, run: required('run'), reason: required('reason'), since: v.since }),
          ...by,
        }),
      );
    return output(await tool('recipe_get', { project }));
  }
  if (command === 'plans') {
    const project = required('project');
    if (action === 'save' || action === 'derive') {
      // The exact config file, stored and handed to the supervisor byte for byte.
      const file = v['config-yaml-file'],
        yaml =
          file === undefined
            ? undefined
            : file === '-'
              ? await (async () => {
                  let text = '';
                  for await (const chunk of process.stdin) text += chunk.toString();
                  return text;
                })()
              : await fs.readFile(file, 'utf8');
      if (action === 'derive')
        return output(
          await tool('plan_derive', {
            ...extra(),
            ...defined({ project, id: v.id, name: v.name, config_yaml: yaml }),
          }),
        );
      return output(
        await tool('plan_save', {
          ...extra(),
          ...defined({ project, id: required('id'), name: v.name, config_yaml: yaml }),
          ...by,
        }),
      );
    }
    if (action === 'delete')
      return output(await tool('plan_delete', { project, id: required('id'), ...by }));
    if (action === 'queue') return output(await tool('plan_queue', { project }));
    if (action === 'claim')
      return output(
        await tool('plan_claim', {
          project,
          host: required('host'),
          free_gpus: gpuIds(required('free-gpus')),
          by: required('by'),
          ...(v['dry-run'] ? { dryRun: true } : {}),
        }),
      );
    if (action === 'move')
      return output(
        await tool('plan_move', {
          ...defined({ project, id: required('id'), before: v.before, after: v.after }),
          ...by,
          ...(v['dry-run'] ? { dryRun: true } : {}),
        }),
      );
    return output(await tool('plans_list', { project }));
  }
  if (command === 'gpus') {
    const project = required('project');
    if (action === 'save')
      return output(
        await tool('gpus_save', {
          ...extra(),
          ...defined({
            project,
            host: required('host'),
            gpus: gpuIds(required('gpus')),
            model: v.model,
            memory_gb: v['memory-gb'] === undefined ? undefined : Number(v['memory-gb']),
            note: v.note,
          }),
          ...(v.reserved ? { allowed: false } : v.allowed ? { allowed: true } : {}),
          ...(v.replace ? { replace: true } : {}),
          ...by,
          ...(v['dry-run'] ? { dryRun: true } : {}),
        }),
      );
    if (action === 'delete')
      return output(
        await tool('gpus_delete', {
          project,
          host: required('host'),
          ...(v.gpus ? { gpus: gpuIds(v.gpus) } : {}),
          ...by,
        }),
      );
    return output(await tool('gpus_list', { project }));
  }
  if (command === 'hosts') {
    if (action === 'save')
      return output(
        await tool('host_save', {
          ...extra(),
          ...defined({
            host: required('host'),
            rename_to: v['rename-to'],
            hostname: v.hostname,
            note: v.note,
          }),
          ...by,
          ...(v['dry-run'] ? { dryRun: true } : {}),
        }),
      );
    if (action === 'delete') return output(await tool('host_delete', { host: required('host'), ...by }));
    if (action === 'heartbeat')
      return output(
        await tool('host_heartbeat', {
          ...defined({ host: required('host'), version: v.version, note: v.note }),
          ...(v['free-gpus'] !== undefined ? { free_gpus: gpuIds(v['free-gpus']) } : {}),
          ...by,
        }),
      );
    return output(await tool('hosts_list', {}));
  }
  if (command === 'connectors') {
    if (action === 'save')
      return output(
        await tool('connector_save', {
          ...extra(),
          ...defined({ host: required('host'), destination: v.destination, note: v.note }),
          ...(v.enable ? { enabled: true } : v.disable ? { enabled: false } : {}),
          ...by,
          ...(v['dry-run'] ? { dryRun: true } : {}),
        }),
      );
    if (action === 'delete' || action === 'restart')
      return output(
        await tool(action === 'delete' ? 'connector_delete' : 'connector_restart', {
          host: required('host'),
          ...by,
        }),
      );
    return output(await tool('connector_list', {}));
  }
  if (command === 'journal') {
    if (action === 'add')
      return output(
        await tool('journal_add', {
          ...defined({
            run: required('run'),
            text: required('text'),
            time: v.time,
            update: num(v.update),
            key: v.key,
          }),
          ...by,
        }),
      );
    return output(await tool('journal_list', defined({ run: v.run, project: v.project })));
  }
  if (command === 'projects') {
    if (action === 'list') return output(await request('/api/projects'));
    const id=required('id');
    if(action==='show')return output(await tool('project_get',{id}));
    if(action==='create')return output(await tool('project_create',{id,name:required('name'),...(v.description!==undefined?{description:v.description}:{})}));
    if(action==='rename')return output(await tool('project_update',{id,name:required('name')}));
    if(action==='describe'){
      if(v.description!==undefined&&v['description-file']!==undefined)throw Error('Use either --description or --description-file');
      let description=v.description;
      if(v['description-file']==='-'){description='';for await(const chunk of process.stdin)description+=chunk.toString();}
      else if(v['description-file'])description=await fs.readFile(v['description-file'],'utf8');
      if(description===undefined)throw Error('--description or --description-file is required');
      return output(await tool('project_update',{id,description}));
    }
    if(action==='archive'||action==='restore')return output(await tool('project_update',{id,archived:action==='archive'}));
    if(action==='delete')return output(await tool('project_delete',{id,confirm:required('confirm')}));
    throw Error('Unknown project action');
  }
  if (command === 'views') {
    if (action === 'list') return output(await request('/api/views'));
    if (action === 'get') return output(await tool('view_get', { id: required('id') }));
    if (action === 'create')
      return output(
        await tool('view_create', { name: required('name'), project: v.project || '' }),
      );
    if (action === 'rename')
      return output(await tool('view_rename', { id: required('id'), name: required('name') }));
    if (action === 'delete')
      return output(
        await request('/api/views/' + encodeURIComponent(required('id')), undefined, 'DELETE'),
      );
    throw Error('Unknown view action');
  }
  if (command === 'panels') {
    const args: any = { view: required('view') };
    if (action !== 'add') args.id = required('id');
    for (const k of ['plugin', 'metric', 'name'] as const)
      if (v[k]) args[k === 'name' ? 'title' : k] = v[k];
    if (v.metrics) args.metrics = csv(v.metrics);
    if (v.expressions !== undefined) args.expressions = JSON.parse(v.expressions);
    if (action === 'add') args.plugin ||= 'line';
    if (!['add', 'update', 'remove'].includes(action)) throw Error('Unknown panel action');
    return output(await tool('panel_' + action, args));
  }
  if (command === 'select') {
    const args: any = { view: required('view') };
    if (v['visible-file'] === '-' && v['solo-file'] === '-')
      throw Error('Use standard input for one selection at a time.');
    for (const field of ['visible', 'solo'] as const) {
      const file = v[`${field}-file`];
      if (v[field] !== undefined && file !== undefined)
        throw Error(`Use either --${field} or --${field}-file.`);
      if (file !== undefined) {
        const source = `--${field}-file ${file === '-' ? '(standard input)' : file}`;
        let text: string;
        if (file === '-') {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
          text = Buffer.concat(chunks).toString('utf8');
        } else
          text = await fs.readFile(file, 'utf8').catch((error) => {
            throw Error(
              error.code === 'ENOENT' ? `${source}: file not found` : `${source}: ${error.message}`,
            );
          });
        let ids: unknown;
        try {
          ids = JSON.parse(text);
        } catch (error) {
          throw Error(`${source}: expected a JSON array of run IDs (${(error as Error).message})`);
        }
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))
          throw Error(`${source}: expected a JSON array of run IDs`);
        args[field] = ids;
      } else if (v[field] !== undefined) args[field] = csv(v[field]);
    }
    return output(await tool('runs_select', args));
  }
  if (command === 'plugins') {
    if (action === 'list') return output(await request('/api/plugins'));
    if (action === 'install')
      return output(await request('/api/plugins/install', { source: required('source') }));
    if (!['update', 'enable', 'disable', 'remove'].includes(action))
      throw Error('Unknown plugin action');
    return output(
      await request('/api/plugins/' + encodeURIComponent(required('id')) + '/' + action, {}),
    );
  }
  if (command === 'artifacts') {
    if (action === 'list') return output(await request('/api/artifacts'));
    if (action === 'show')
      return output(await request('/api/artifacts/' + encodeURIComponent(required('id'))));
    if (action === 'alias')
      return output(
        await request('/api/artifacts/' + encodeURIComponent(required('id')) + '/aliases', {
          aliases: csv(required('alias')),
        }),
      );
    if (action === 'log') {
      const project = required('project').split('/');
      if (project.length !== 2) throw Error('Project must be entity/project');
      const source = resolve(required('path'));
      const artifact = await request('/api/artifacts', {
        entity: project[0],
        project: project[1],
        name: required('name'),
        type: v.type || 'dataset',
      });
      const files: { path: string; name: string }[] = [];
      async function walk(path: string, prefix = '') {
        for (const entry of await fs.readdir(path, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) throw Error('Symlinks are not supported');
          if (entry.isDirectory()) await walk(join(path, entry.name), prefix + entry.name + '/');
          else if (entry.isFile())
            files.push({ path: join(path, entry.name), name: prefix + entry.name });
        }
      }
      if ((await fs.stat(source)).isDirectory()) await walk(source);
      else files.push({ path: source, name: basename(source) });
      for (const file of files) {
        const response = await fetch(
          base + `/storage/artifacts/${artifact.id}/files/${encodeURIComponent(file.name)}`,
          {
            method: 'PUT',
            headers: {
              'content-type': 'application/octet-stream',
              ...(process.env.RANDL_API_KEY
                ? { Authorization: 'Bearer ' + process.env.RANDL_API_KEY }
                : {}),
            },
            body: await openAsBlob(file.path),
          },
        );
        if (!response.ok) throw Error(await response.text());
      }
      const result = await request('/api/artifacts/' + artifact.id + '/commit', {});
      if (v.alias)
        await request('/api/artifacts/' + artifact.id + '/aliases', { aliases: csv(v.alias) });
      return output(result);
    }
    if (action === 'download') {
      const id = required('id'),
        target = resolve(required('output'));
      const { files } = await request('/api/artifacts/' + encodeURIComponent(id));
      for (const file of files) {
        const destination = resolve(target, file.name);
        if (!contained(target, destination)) throw Error('Unsafe artifact file path');
        await fs.mkdir(dirname(destination), { recursive: true });
        const response = await fetch(
          base + `/storage/artifacts/${id}/files/${encodeURIComponent(file.name)}`,
          {
            headers: process.env.RANDL_API_KEY
              ? { Authorization: 'Bearer ' + process.env.RANDL_API_KEY }
              : {},
          },
        );
        if (!response.ok) throw Error('Download failed');
        await pipeline(
          Readable.fromWeb(response.body as any),
          createWriteStream(destination, { flags: 'wx' }),
        );
      }
      return output({ directory: target, files: files.length });
    }
    throw Error('Unknown artifact action');
  }
  if (command === 'agent') {
    const message = p.slice(1).join(' ');
    if (!message) throw Error('Supply an agent prompt');
    const r = await fetch(base + '/api/agent/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(process.env.RANDL_API_KEY
          ? { Authorization: 'Bearer ' + process.env.RANDL_API_KEY }
          : {}),
      },
      body: JSON.stringify({ session: v.session || 'cli', message }),
    });
    if (!r.ok) throw Error(await r.text());
    const reader = r.body!.getReader(),
      decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if(event.type==='confirmation') {
          const allowed=(v['confirm-delete-project']||[]).includes(event.project.id);
          await request('/api/agent/confirm',{session:v.session||'cli',call:event.id,token:event.token,decision:allowed?'confirm':'decline',...(allowed?{name:event.project.name}:{reason:'cli-not-allowed'})});
          process.stderr.write(allowed?'Confirmed deleting project '+event.project.name+' ('+event.project.id+').\n':'Declined deleting project '+event.project.name+' ('+event.project.id+'). To allow it, rerun with --confirm-delete-project '+event.project.id+'.\n');
        }
        else if (event.type === 'text') process.stdout.write(event.text);
        else if (event.type === 'error') throw Error(event.text);
        else if (event.type === 'tool_start') process.stderr.write(`\n[${event.name}]\n`);
      }
    }
    process.stdout.write('\n');
    return;
  }
  throw Error('Unknown command; use randl --help');
}
main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
