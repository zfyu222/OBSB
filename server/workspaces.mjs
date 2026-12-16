import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

function pressure() {
  try {
    return Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) < 2 * 1024 ** 2;
  } catch {
    return false;
  }
}

// One pair per account. Reserve the slot synchronously, even on cold start.
// No other request can publish this turn's private draft or release its lease.
export function workspaces(docker, idleMs = Infinity, limit = 4, lowMemory = pressure) {
  const pairs = new Map(),
    idle = new Map();
  let closed = false;
  function unpark(pair) {
    clearTimeout(pair.timer);
    idle.delete(pair);
  }
  async function dispose(pair) {
    if (pair.closing) return pair.closing;
    unpark(pair);
    clearInterval(pair.heartbeat);
    if (pairs.get(pair.owner) === pair) pairs.delete(pair.owner);
    pair.closing = Promise.all(
      pair.names.map(async (name) => {
        try {
          await docker(['kill', name]);
        } catch {
          const present = await docker(['ps', '-aq', '--filter', 'name=^/' + name + '$']);
          if (present) await docker(['rm', '-f', name]);
        }
      })
    ).catch(() => console.warn('工作区清理失败，等待心跳超时'));
    return pair.closing;
  }
  function retire(pair) {
    pair.retired = true;
    if (!pair.busy.size) return dispose(pair);
  }
  function park(pair) {
    if (closed || pair.retired || !limit || lowMemory()) return dispose(pair);
    if (idle.size >= limit) void retire(idle.keys().next().value);
    idle.set(pair, true);
    if (Number.isFinite(idleMs)) pair.timer = setTimeout(() => void retire(pair), idleMs).unref();
  }
  async function healthy(pair) {
    const [control, executor] = await Promise.all(pair.names.map((n) => docker(['top', n, '-eo', 'pid'])));
    return /^PID(?:\s+\d+){2,6}$/.test(control.trim()) && /^PID(?:\s+\d+){2}$/.test(executor.trim());
  }
  function allocate({ owner, identity, start, activity }) {
    activity?.('workspace');
    const id = 'obsb-turn-' + randomUUID();
    const pair = { owner, identity, names: [id, id + '-exec'], busy: new Set() };
    pairs.set(owner, pair);
    pair.ready = Promise.resolve()
      .then(() => start(...pair.names))
      .then(() => {
        // PID 1 forwards this signal to the standby worker. If the manager
        // disappears both containers expire without needing a cleanup daemon.
        pair.heartbeat = setInterval(async () => {
          if (idle.has(pair) && lowMemory()) return retire(pair);
          try {
            await Promise.all(pair.names.map((name) => docker(['kill', '--signal=USR2', name])));
          } catch {
            void retire(pair);
          }
        }, 180000).unref();
      });
    return pair;
  }
  return {
    async release(owner) {
      const pair = pairs.get(owner);
      if (pair) {
        pair.revoked = true;
        await retire(pair);
      }
    },
    async close() {
      closed = true;
      await Promise.all([...pairs.values()].map(retire));
    },
    async run(opts) {
      const { owner, slot = 0, identity, signal, activity, execute, draft, authorized } = opts;
      signal.throwIfAborted();
      if (closed || !Number.isInteger(slot) || slot < 0 || slot > 3) throw Error('工作区不可用');
      let pair = pairs.get(owner);
      if (pair && (pair.identity !== identity || pair.retired)) {
        void retire(pair);
        pair = undefined;
      }
      if (pair?.busy.has(slot)) throw Error('工作区不可用');
      if (pair && idle.has(pair)) {
        unpark(pair);
        pair.checking = healthy(pair).catch(() => false);
      }
      const existing = !!pair;
      const preflight = pair?.checking;
      pair ??= allocate(opts);
      pair.busy.add(slot);
      let space;
      try {
        await pair.ready;
        if (preflight && !(await preflight)) {
          // Preflight is shared by concurrent arrivals. Never replay a prompt.
          if (closed || pair.revoked) throw Error('工作区不可用');
          pair.busy.delete(slot);
          void retire(pair);
          if (!pair.busy.size) await dispose(pair);
          return this.run(opts);
        }
        if (closed || pair.retired) throw Error('工作区不可用');
        if (existing) activity?.('reuse');
        signal.throwIfAborted();
        space = draft?.();
        const result = await execute(pair.names[0], space?.prepare(), space);
        signal.throwIfAborted();
        if (closed || !result?.text?.trim() || (authorized && !authorized())) throw Error('任务未能安全结束');
        space?.commit();
        activity?.('saving');
        return result;
      } catch (error) {
        if (
          error.retire ||
          (!signal.aborted && !['write_conflict', 'unsupported_change', 'agent_format', 'agent_steps', 'agent_incomplete'].includes(error.code)) ||
          !opts.cancelSafe
        )
          pair.retired = true;
        throw error;
      } finally {
        try {
          space?.dispose();
        } finally {
          pair.busy.delete(slot);
          if (!pair.busy.size && !pair.closing) {
            if (!pair.retired && !(await healthy(pair).catch(() => false)) && !pair.busy.size) pair.retired = true;
            if (!pair.busy.size && !pair.closing) await park(pair);
          }
        }
      }
    }
  };
}
