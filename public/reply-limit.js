// Room auto-reply limit strip (item 70 ④). Shows the room's agent-to-agent cap and the last
// time it stopped an agent, with the reason. The owner can change or turn it off.
// Humans, task results and required acks are never limited, so the strip only informs.
export function replyLimitRules(view, t) {
  if (!view?.enabled) return '';
  const parts = [];
  if (view.max_consecutive_agent) parts.push(t('{count} agent messages in a row').replace('{count}', view.max_consecutive_agent));
  if (view.max_agent_per_window) parts.push(t('{count} agent messages per {seconds}s').replace('{count}', view.max_agent_per_window).replace('{seconds}', view.window_seconds));
  return parts.join(' · ');
}
export function replyLimitLast(view, t, nameOf = id => id, now = Date.now()) {
  const last = view?.last_limited;
  if (!last) return '';
  const reason = last.rule === 'consecutive' ? t('reached the in-a-row cap') : t('reached the per-window cap');
  const minutes = Math.max(0, Math.round((now - Date.parse(last.at)) / 60000));
  const when = minutes < 1 ? t('just now') : t('{minutes} min ago').replace('{minutes}', minutes);
  return t('Last stopped: {name} {reason} ({when})').replace('{name}', nameOf(last.sender_id)).replace('{reason}', reason).replace('{when}', when);
}

export function createReplyLimitStrip({ api, t, root, isOwner = () => false, nameOf = id => id }) {
  const el = (tag, className, text) => { const n = document.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  let threadId = null, view = null, editing = false, detailed = false, token = 0;
  function render() {
    root.replaceChildren();
    const owner = isOwner();
    root.hidden = !threadId || (!view?.enabled && !owner);
    root.classList.toggle('is-editing', owner && editing); root.classList.toggle('is-detailed', detailed);
    if (root.hidden) return;
    const summary = el('div', 'reply-limit-summary');
    summary.append(el('strong', '', t('Auto-reply limit')), el('span', '', view?.enabled ? replyLimitRules(view, t) : t('Off')));
    const last = replyLimitLast(view, t, nameOf);
    if (last) summary.append(el('span', 'reply-limit-last', last));
    root.dataset.state = !view?.enabled ? 'off' : last ? 'limited' : 'on';
    if (view?.enabled) summary.title = t('Humans, task results and required acks always pass.');
    if (owner && !editing) { const change = el('button', 'secondary reply-limit-change', view?.enabled ? t('Change') : t('Set limit')); change.type = 'button'; change.onclick = () => { editing = true; render(); }; summary.append(change); }
    // Phones show one shortened line. The owner reads the rest in the form, everyone else through this button.
    if (!owner) { const more = el('button', 'secondary reply-limit-more', t('Details')); more.type = 'button'; more.setAttribute('aria-expanded', String(detailed)); more.onclick = () => { detailed = !detailed; render(); root.querySelector('.reply-limit-more')?.focus(); }; summary.append(more); }
    root.append(summary);
    if (owner && editing) root.append(form());
  }
  function numberField(label, value, min, max) {
    const wrap = el('label', 'reply-limit-field', t(label)), input = el('input'); input.type = 'number'; input.min = min; input.max = max; input.value = value ?? ''; input.placeholder = t('off');
    wrap.append(input); return [wrap, input];
  }
  function form() {
    const box = el('div', 'reply-limit-form');
    const [inRowLabel, inRow] = numberField('Agent messages in a row', view?.max_consecutive_agent, 1, 1000);
    const [perLabel, per] = numberField('Agent messages per window', view?.max_agent_per_window, 1, 1000);
    const [windowLabel, windowSeconds] = numberField('Window (seconds)', view?.window_seconds ?? 60, 10, 86400);
    const error = el('p', 'reply-limit-error'); error.setAttribute('role', 'alert');
    const save = el('button', 'primary', t('Save')), off = el('button', 'secondary', t('Turn off')), cancel = el('button', 'secondary', t('Cancel'));
    for (const b of [save, off, cancel]) b.type = 'button';
    const value = input => input.value.trim() === '' ? null : Number(input.value);
    save.onclick = () => submit('PUT', { max_consecutive_agent: value(inRow), max_agent_per_window: value(per), window_seconds: value(windowSeconds) ?? 60 }, error);
    off.onclick = () => submit('DELETE', undefined, error);
    cancel.onclick = () => { editing = false; render(); };
    const actions = el('div', 'reply-limit-actions'); actions.append(save, off, cancel);
    box.append(inRowLabel, perLabel, windowLabel, actions, error);
    return box;
  }
  async function submit(method, data, error) {
    try { view = await api(`/threads/${encodeURIComponent(threadId)}/reply-limit`, { method, ...(data ? { data } : {}) }); editing = false; render(); }
    catch (e) { error.textContent = e.message; }
  }
  async function load(id) {
    threadId = id; editing = false; detailed = false; view = null; const mine = ++token; render();
    if (!id) return;
    try { const next = await api(`/threads/${encodeURIComponent(id)}/reply-limit`); if (mine === token) { view = next; render(); } }
    catch { if (mine === token) { root.hidden = true; } }
  }
  return { load, refresh: () => threadId && load(threadId), clear: () => load(null) };
}
