// Keeps each enabled connector's SSH reverse tunnel up (docs/guides/planning.md "Connectors"):
// ssh -N -R from this server to the host, so the host reaches this server on its own
// 127.0.0.1. Every check_seconds it asks the host whether the forward answers (ssh to the host
// and curl the forwarded port); a failed check counts only while this server answers locally,
// and `failures` of them in a row restart the tunnel. A tunnel that exits is started again
// after a backoff. Only processes started here are stopped, by their PID; the PIDs are kept in
// the data directory, so a server killed without shutting down stops its orphans next start.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Connector } from './hosts.js';

export type ConnectorStatus = 'off' | 'stopped' | 'connecting' | 'up' | 'failing';
export type ConnectorState = {
  host: string;
  status: ConnectorStatus;
  /** Since when it has had this status. */
  since: number;
  pid: number | null;
  /** When the running ssh started. */
  started: number | null;
  last_check: number | null;
  last_ok: number | null;
  /** Failed checks in a row. */
  failures: number;
  restarts: number;
  /** When the next start is due, while it waits out a backoff. */
  next_attempt: number | null;
  /**
   * What is wrong, while failing: port_in_use (another process holds the port on the host, such
   * as a tunnel started by hand), check_failed (the forward did not answer on the host),
   * check_unavailable (the host could not run the check: no curl there; not counted),
   * ssh_exited (ssh ended or could not start); `error` has ssh's own words.
   */
  problem: 'port_in_use' | 'check_failed' | 'check_unavailable' | 'ssh_exited' | null;
  error: string | null;
  log: { at: number; text: string }[];
};
export type SupervisorOptions = {
  /** Where tunnels forward to: this server's address and port. */
  localHost: string;
  localPort: number;
  /** The ssh binary. */
  ssh?: string;
  /** Where the PIDs of started tunnels are kept. */
  pidFile: string;
  /** Whether this server answers locally; defaults to fetching its /api/health. */
  localCheck?: () => Promise<boolean>;
  /** Milliseconds: first check after a start, shortest and longest backoff. */
  firstCheck?: number;
  backoffMin?: number;
  backoffMax?: number;
  /** Milliseconds between checks in place of each connector's check_seconds (tests). */
  checkInterval?: number;
};
const logLimit = 60;
const now = () => Date.now() / 1000;

/** The forward's address on the host, as ssh -R and a URL take it. */
const bracket = (address: string) => (address.includes(':') ? `[${address}]` : address);
const checkAddress = (bind: string) =>
  ['0.0.0.0', '::', '', 'localhost'].includes(bind) ? '127.0.0.1' : bind;

class Tunnel {
  config: Connector;
  child: ChildProcess | null = null;
  state: ConnectorState;
  private checkTimer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private backoff: number;
  private checking: ChildProcess | null = null;
  private stopped = false;
  constructor(
    config: Connector,
    readonly options: Required<Omit<SupervisorOptions, 'localCheck'>> & {
      localCheck: () => Promise<boolean>;
    },
    readonly remember: () => void,
  ) {
    this.config = config;
    this.backoff = options.backoffMin;
    this.state = {
      host: config.host,
      status: 'stopped',
      since: now(),
      pid: null,
      started: null,
      last_check: null,
      last_ok: null,
      failures: 0,
      restarts: 0,
      next_attempt: null,
      problem: null,
      error: null,
      log: [],
    };
  }
  get remotePort() {
    return this.config.remote_port ?? this.options.localPort;
  }
  /** ssh arguments for the tunnel. */
  args() {
    const { localHost, localPort } = this.options;
    return [
      '-N',
      '-T',
      '-o',
      'BatchMode=yes',
      // Its own connection, not a shared master's, so stopping this ssh frees the port.
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=15',
      '-R',
      `${bracket(this.config.remote_bind)}:${this.remotePort}:${bracket(localHost)}:${localPort}`,
      '--',
      this.config.destination,
    ];
  }
  /** ssh arguments for the check on the host. */
  checkArgs() {
    return [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      // Forwards the SSH config adds to the destination would collide with the tunnel's.
      '-o',
      'ClearAllForwardings=yes',
      '--',
      this.config.destination,
      // Any HTTP answer (401 on a server with an API key included) means the forward works.
      `curl -sS -m 5 -o /dev/null http://${bracket(checkAddress(this.config.remote_bind))}:${this.remotePort}/api/health`,
    ];
  }
  note(text: string) {
    for (const line of text
      .split('\n')
      .map((item) => item.trim())
      .filter(Boolean)) {
      this.state.log.push({ at: now(), text: line.slice(0, 500) });
      if (this.state.log.length > logLimit) this.state.log.shift();
    }
  }
  private set(
    status: ConnectorStatus,
    problem: ConnectorState['problem'] = this.state.problem,
    error: string | null = this.state.error,
  ) {
    if (this.state.status !== status) this.state.since = now();
    this.state.status = status;
    this.state.problem = problem;
    this.state.error = error;
  }
  start() {
    this.stopped = false;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    this.state.next_attempt = null;
    if (this.child) return;
    const args = this.args();
    this.note(`Starting: ssh ${args.join(' ')}`);
    let child: ChildProcess;
    try {
      child = spawn(this.options.ssh, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      this.note(String(error));
      this.set('failing', 'ssh_exited', String(error));
      return this.retry();
    }
    this.child = child;
    this.state.pid = child.pid ?? null;
    this.state.started = now();
    this.state.failures = 0;
    this.set('connecting', null, null);
    this.remember();
    const output = (data: Buffer) => {
      if (this.child !== child) return;
      const text = data.toString();
      this.note(text);
      if (/remote port forwarding failed|address already in use|cannot listen to port/i.test(text))
        this.state.problem = 'port_in_use';
      const last = text.trim().split('\n').at(-1);
      if (last) this.state.error = last.slice(0, 500);
    };
    child.stdout?.on('data', output);
    child.stderr?.on('data', output);
    child.on('error', (error) => {
      if (this.child !== child) return;
      this.note(String(error));
      this.state.error = error.message;
      this.state.problem = 'ssh_exited';
    });
    child.on('exit', (code, signal) => {
      this.note(`ssh exited (${signal ?? 'code ' + code})`);
      // Stopped here (kill): whoever stopped it decides what comes next.
      if (this.child !== child) return;
      this.detach();
      if (this.stopped) return this.set('stopped', null, null);
      this.set(
        'failing',
        this.state.problem === 'port_in_use' ? 'port_in_use' : 'ssh_exited',
        this.state.error ?? `ssh exited (${signal ?? 'code ' + code})`,
      );
      this.retry();
    });
    this.schedule(this.options.firstCheck);
  }
  /** Starts again after the backoff, which doubles up to its longest. */
  private retry() {
    if (this.stopped) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.options.backoffMax, this.backoff * 2);
    this.state.next_attempt = now() + wait / 1000;
    this.note(`Next start in ${Math.round(wait / 1000)} s`);
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      this.state.restarts++;
      this.start();
    }, wait);
  }
  private schedule(delay: number) {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => void this.check(), delay);
  }
  /** Asks the host whether the forward answers; restarts the tunnel after `failures` misses. */
  async check() {
    this.checkTimer = null;
    const expectedChild = this.child;
    if (!expectedChild || this.stopped) return;
    const result = await this.remoteCheck();
    if (this.child !== expectedChild || this.stopped) return;
    this.state.last_check = now();
    if (result.ok) {
      this.state.last_ok = this.state.last_check;
      this.state.failures = 0;
      this.backoff = this.options.backoffMin;
      this.set('up', null, null);
    } else if (result.unavailable) {
      // The check could not run there (no curl): it says nothing about the tunnel.
      this.note(`The check could not run on the host: ${result.error}`);
      this.set(this.state.status === 'up' ? 'up' : 'connecting', 'check_unavailable', result.error);
    } else {
      const localOk = await this.options.localCheck();
      if (this.child !== expectedChild || this.stopped) return;
      if (!localOk) {
        this.note('Check failed while this server did not answer locally; not counted.');
      } else {
        this.state.failures++;
        this.note(
          `Check failed (${this.state.failures} of ${this.config.failures}): ${result.error}`,
        );
        this.set('failing', 'check_failed', result.error);
        if (this.state.failures >= this.config.failures) {
          this.note('Restarting the tunnel.');
          this.state.restarts++;
          await this.kill();
          if (!this.stopped) this.start();
          return;
        }
      }
    }
    if (this.child !== expectedChild || this.stopped) return;
    this.schedule(this.options.checkInterval || this.config.check_seconds * 1000);
  }
  private remoteCheck(): Promise<{ ok: boolean; unavailable?: boolean; error: string }> {
    return new Promise((resolve) => {
      let error = '';
      const child = spawn(this.options.ssh, this.checkArgs(), {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      this.checking = child;
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.stderr?.on('data', (data) => (error += data.toString()));
      child.on('error', (failure) => (error += failure.message));
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (this.checking === child) this.checking = null;
        resolve({
          ok: code === 0,
          // The remote shell's codes for a command it cannot find or run.
          unavailable: code === 126 || code === 127,
          error: error.trim().split('\n').at(-1) || (signal ? `timed out` : `exit ${code}`),
        });
      });
    });
  }
  private detach() {
    this.child = null;
    this.state.pid = null;
    this.state.started = null;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    const checking = this.checking;
    this.checking = null;
    checking?.kill('SIGKILL');
    this.remember();
  }
  /** Stops the running ssh: SIGTERM, then SIGKILL after three seconds. */
  kill() {
    const child = this.child;
    this.detach();
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
  async stop() {
    this.stopped = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    this.state.next_attempt = null;
    await this.kill();
    this.set('stopped', null, null);
  }
}

export class ConnectorSupervisor {
  private tunnels = new Map<string, Tunnel>();
  private options: Required<Omit<SupervisorOptions, 'localCheck'>> & {
    localCheck: () => Promise<boolean>;
  };
  private closed = false;
  constructor(
    /** The stored connectors (hosts.ts). */
    readonly load: () => Promise<Connector[]>,
    options: SupervisorOptions,
  ) {
    const url = `http://${bracket(options.localHost)}:${options.localPort}/api/health`;
    this.options = {
      ssh: 'ssh',
      firstCheck: 5000,
      backoffMin: 5000,
      backoffMax: 300_000,
      checkInterval: 0,
      localCheck: async () => {
        // Any HTTP answer: a server with an API key answers 401 without one.
        try {
          await fetch(url, { signal: AbortSignal.timeout(5000) });
          return true;
        } catch {
          return false;
        }
      },
      ...options,
    };
  }
  /** Stops tunnels a server before this one started and left running, then starts the enabled ones. */
  async start() {
    this.reap();
    await this.sync();
  }
  /** Reads the stored connectors again: starts new or enabled ones, stops removed or disabled ones, restarts changed ones. */
  sync() {
    // One at a time, so two saves never start a tunnel twice.
    this.syncing = this.syncing.then(() => this.syncNow()).catch(() => {});
    return this.syncing;
  }
  private syncing: Promise<void> = Promise.resolve();
  private async syncNow() {
    if (this.closed) return;
    const configs = await this.load(),
      seen = new Set<string>();
    for (const config of configs) {
      seen.add(config.host);
      let tunnel = this.tunnels.get(config.host);
      const changed =
        tunnel &&
        JSON.stringify(tunnel.args()) !==
          JSON.stringify(new Tunnel(config, this.options, () => {}).args());
      if (!tunnel) {
        tunnel = new Tunnel(config, this.options, () => this.remember());
        this.tunnels.set(config.host, tunnel);
      }
      tunnel.config = config;
      if (!config.enabled) {
        if (tunnel.state.status !== 'stopped' || tunnel.child) await tunnel.stop();
      } else if (changed) {
        tunnel.note('Settings changed; restarting.');
        await tunnel.stop();
        tunnel.start();
      } else if (!tunnel.child && tunnel.state.next_attempt === null) tunnel.start();
    }
    for (const [host, tunnel] of this.tunnels)
      if (!seen.has(host)) {
        await tunnel.stop();
        this.tunnels.delete(host);
      }
  }
  async restart(host: string) {
    await this.syncing;
    const tunnel = this.tunnels.get(host);
    if (!tunnel || !tunnel.config.enabled) return false;
    tunnel.note('Restart requested.');
    await tunnel.stop();
    tunnel.state.restarts++;
    tunnel.start();
    return true;
  }
  state(host: string) {
    return this.tunnels.get(host)?.state ?? null;
  }
  async close() {
    this.closed = true;
    await Promise.all([...this.tunnels.values()].map((tunnel) => tunnel.stop()));
    this.remember();
  }
  /** Keeps the PIDs of running tunnels with their arguments and this server's PID. */
  private remember() {
    const running = [...this.tunnels.values()]
      .filter((tunnel) => tunnel.child?.pid)
      .map((tunnel) => ({ pid: tunnel.child!.pid!, args: [this.options.ssh, ...tunnel.args()] }));
    try {
      writeFileSync(this.options.pidFile, JSON.stringify({ server: process.pid, running }));
    } catch {
      // Without the file, tunnels left by a killed server end when their ssh times out.
    }
  }
  /**
   * Stops tunnels recorded by a server that is no longer running: only a process whose command
   * line is exactly the one it started. A recorded server still running (another server on a
   * copy of this data directory) keeps its tunnels.
   */
  private reap() {
    let recorded: { server: number; running: { pid: number; args: string[] }[] };
    try {
      recorded = JSON.parse(readFileSync(this.options.pidFile, 'utf8'));
    } catch {
      return;
    }
    if (recorded.server !== process.pid && alive(recorded.server)) return;
    for (const { pid, args } of recorded.running ?? []) {
      let line: string;
      try {
        line = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      } catch {
        continue;
      }
      if (line.split('\0').slice(0, -1).join('\0') === args.join('\0'))
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // It ended on its own.
        }
    }
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
