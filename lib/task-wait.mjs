import { assertCond, QuadError } from './store.mjs';
import { watchSqlite } from './sqlite-watch.mjs';

const terminal = task => task.state === 'completed' || task.state === 'failed';

function integerParam(params, name, fallback, max) {
  const values = params.getAll(name);
  if (!values.length) return fallback;
  const value = Number(values[0]);
  assertCond(values.length === 1 && /^\d{1,16}$/.test(values[0]) && Number.isSafeInteger(value) && value <= max,
    name === 'timeout' ? 'INVALID_WAIT_TIMEOUT' : 'INVALID_WAIT_SEQUENCE');
  return value;
}

export function parseWaitQuery(params) {
  const ids = params.getAll('messageId');
  assertCond(ids.length === 1 && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(ids[0]), 'INVALID_MESSAGE_ID');
  assertCond([...params.keys()].every(key => ['messageId', 'timeout', 'afterSeq'].includes(key)), 'UNKNOWN_PARAMETER');
  return { messageId: ids[0], timeout: integerParam(params, 'timeout', 60, 240),
    afterSeq: integerParam(params, 'afterSeq', undefined, Number.MAX_SAFE_INTEGER) };
}

export function createTaskWaiter(store) {
  const pending = new Set();
  let stopWatch;
  let fallback;

  function check() {
    const snapshots = new Map();
    for (const entry of pending) {
      try {
        const key = `${entry.messageId}`;
        if (!snapshots.has(key)) snapshots.set(key, store.taskSnapshot(entry.messageId));
        const snapshot = snapshots.get(key);
        if (terminal(snapshot.task) || snapshot.seq > entry.afterSeq) entry.finish(null, { ...snapshot, waited: true, timedOut: false });
      } catch (error) { entry.finish(error); }
    }
  }

  function stopIdle() {
    if (pending.size) return;
    stopWatch?.();
    stopWatch = undefined;
    clearInterval(fallback);
    fallback = undefined;
  }

  function wait({ messageId, timeout, afterSeq }, signal) {
    const initial = store.taskSnapshot(messageId);
    const seq = afterSeq ?? initial.seq;
    const ready = terminal(initial.task) || initial.seq > seq;
    if (ready || timeout === 0) return Promise.resolve({ ...initial, waited: true, timedOut: !ready });
    if (signal.aborted) return Promise.resolve(null);
    if (pending.size >= 64) throw new QuadError('WAIT_CAPACITY_REACHED');

    return new Promise((resolve, reject) => {
      const entry = { messageId, afterSeq: seq, finish };
      const cancel = () => finish(null, null);
      const timer = setTimeout(() => {
        try {
          const snapshot = store.taskSnapshot(messageId);
          const timedOut = !terminal(snapshot.task) && snapshot.seq <= seq;
          finish(null, { ...snapshot, waited: true, timedOut });
        } catch (error) { finish(error); }
      }, timeout * 1000);
      function finish(error, value) {
        if (!pending.delete(entry)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        stopIdle();
        if (error) reject(error);
        else resolve(value);
      }

      pending.add(entry);
      signal.addEventListener('abort', cancel, { once: true });
      if (!fallback) {
        fallback = setInterval(check, 2000);
        fallback.unref();
      }
      if (!stopWatch) {
        try { stopWatch = watchSqlite(store.dbPath, error => { if (error) stopWatch = undefined; check(); }); }
        catch { /* The in-flight fallback continues if file notifications are unavailable. */ }
      }
      check(); // Close the window between capturing the initial sequence and installing the watcher.
    });
  }

  return { wait };
}
