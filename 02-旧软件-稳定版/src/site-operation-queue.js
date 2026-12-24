/* 主进程站点操作队列（纯逻辑，无 Electron / DOM 依赖）。
 *
 * 同一个受控网站窗口只能由一个站点事务操作。渲染层的 TailLease 只能阻止
 * 尚未开始的回写批次，无法撤回已经发出的 IPC；所以主进程也要串行执行
 * 自动回写、老师回评和尾卷直判，不能让它们的 await 交错操作同一个页面。
 *
 * 任务内部需要调用其它站点事务时，应直接调用其函数，不要再次 run()，
 * 否则会排在自己后面等待，形成死锁。
 */
'use strict';

function createQueue() {
  let tail = Promise.resolve();
  let nextId = 1;
  let active = null;
  let pending = 0;
  const completed = [];

  function run(owner, task) {
    if (typeof owner === 'function' && task === undefined) {
      task = owner;
      owner = 'site-operation';
    }
    if (typeof task !== 'function') return Promise.reject(new TypeError('site operation must be a function'));
    const ticket = { id: nextId++, owner: String(owner || 'site-operation'), queuedAt: Date.now() };
    pending++;
    let began = false;
    const start = async () => {
      if (began) throw new Error('site operation ticket started twice');
      began = true;
      pending--;
      const prev = active;
      const entry = { ...ticket, startedAt: Date.now() };
      active = entry;
      try {
        const value = await task();
        completed.push({ ...entry, endedAt: Date.now(), ok: true });
        if (completed.length > 40) completed.shift();
        return value;
      } catch (err) {
        completed.push({ ...entry, endedAt: Date.now(), ok: false });
        if (completed.length > 40) completed.shift();
        throw err;
      } finally {
        active = prev && prev.id !== ticket.id ? prev : null;
      }
    };
    const result = tail.then(start, start);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  function stats() {
    return {
      busy: !!active,
      active: active ? { id: active.id, owner: active.owner, startedAt: active.startedAt } : null,
      pending,
      completed: completed.map(x => ({ ...x }))
    };
  }

  return { run, stats };
}

module.exports = { createQueue };
