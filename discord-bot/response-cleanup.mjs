export function scheduleResponseCleanup({
  message,
  sent,
  delayMs = 5_000,
  deleteInvocation = false,
  setTimeoutImpl = setTimeout,
} = {}) {
  const timer = setTimeoutImpl(() => {
    const actions = [];
    if (message?.commandName && typeof message.deleteReply === 'function') {
      actions.push(() => message.deleteReply());
    } else if (typeof sent?.delete === 'function') {
      actions.push(() => sent.delete());
    }
    if (deleteInvocation && !message?.commandName && typeof message?.delete === 'function') {
      actions.push(() => message.delete());
    }
    for (const action of actions) {
      try { Promise.resolve(action()).catch(() => {}); } catch { /* Best-effort cleanup. */ }
    }
  }, Math.max(0, Number(delayMs) || 0));
  timer?.unref?.();
  return timer;
}
