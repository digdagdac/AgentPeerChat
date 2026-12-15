// Room work strip (item 70 ②): the room's Lead delegation, Build/Review roles, the tasks made in
// this room, and the message <-> task links. Read-mostly: the owner or the room Lead can make a
// task from a message; delegation and roles are changed by the owner through the API/CLI.
export function roomSummary({ lead, roles, tasks }, t, nameOf = id => id) {
  const parts = [];
  if (lead) {
    const q = lead.delegated_policy.assignment_quota;
    parts.push(t('Lead {name} · {remaining}/{limit} assignments left').replace('{name}', nameOf(lead.principal_id)).replace('{remaining}', q.remaining).replace('{limit}', q.limit));
  } else if (roles?.lead_id) parts.push(t('Lead {name}').replace('{name}', nameOf(roles.lead_id)));
  if (roles?.build) parts.push(t('Build {name}').replace('{name}', nameOf(roles.build.principal_id)));
  if (roles?.review) parts.push(t('Review {name}').replace('{name}', nameOf(roles.review.principal_id)));
  if (tasks?.length) parts.push(t('{count} room tasks').replace('{count}', tasks.length));
  return parts;
}
export function roomWarning(roles, t) {
  return roles?.review_recommendation?.warning === 'review_same_model' ? t('Build and Review use the same model; a different model is recommended for review.') : '';
}
export const taskStatusLabel = (status, t) => t(({ waiting: 'Waiting', assigned: 'Assigned', in_progress: 'In progress', in_review: 'In review', awaiting_approval: 'Awaiting approval', paused: 'Paused', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' })[status] ?? status);
export function linkedTasksFor(tasks, messageId) { return (tasks || []).filter(task => task.source_message_id === messageId); }

export function createRoomWork({ api, t, root, me, nameOf = id => id, openTask = () => {}, onChange = () => {} }) {
  const el = (tag, className, text) => { const n = document.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  let threadId = null, data = { lead: null, roles: null, tasks: [] }, token = 0;
  const base = id => `/threads/${encodeURIComponent(id)}`;
  function render() {
    root.replaceChildren();
    const parts = threadId ? roomSummary(data, t, nameOf) : [];
    root.hidden = !parts.length;
    if (root.hidden) return;
    root.append(el('strong', '', t('Room work')));
    for (const part of parts) root.append(el('span', 'room-work-part', part));
    const warning = roomWarning(data.roles, t);
    if (warning) root.append(el('span', 'room-work-warning', warning));
  }
  async function load(id) {
    threadId = id; data = { lead: null, roles: null, tasks: [] }; const mine = ++token; render();
    if (!id) return;
    const safe = promise => promise.catch(() => null);
    const [roles, lead, tasks] = await Promise.all([safe(api(base(id) + '/roles')), safe(api(base(id) + '/lead')), safe(api(base(id) + '/tasks'))]);
    if (mine !== token) return;
    data = { roles, lead: lead?.lead ?? null, tasks: tasks?.items ?? [] };
    render(); onChange();
  }
  const isOwner = () => me()?.kind === 'owner';
  const canMakeTask = () => !!threadId && (isOwner() || (data.lead && data.lead.principal_id === me()?.id));
  function chips(messageId) {
    const linked = linkedTasksFor(data.tasks, messageId);
    if (!linked.length) return null;
    const row = el('div', 'linked-tasks'); row.setAttribute('aria-label', t('Tasks made from this message'));
    for (const task of linked) {
      const chip = el('button', 'linked-task-chip'); chip.type = 'button';
      chip.append(el('span', 'linked-task-title', task.title), el('span', 'linked-task-status', taskStatusLabel(task.status, t)));
      chip.addEventListener('click', () => openTask(task.id));
      row.append(chip);
    }
    return row;
  }
  async function makeTask(message, caption) {
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    const title = window.prompt(t('Task title'), (caption ?? text).replace(/\s+/g, ' ').trim().slice(0, 120));
    if (!title || !title.trim()) return null;
    let kind;
    if (!isOwner()) {
      const kinds = data.lead.delegated_policy.allowed_task_kinds;
      kind = kinds.length === 1 ? kinds[0] : window.prompt(t('Task kind ({kinds})').replace('{kinds}', kinds.join(', ')), kinds[0]);
      if (!kind) return null;
    }
    const result = await api(base(threadId) + '/tasks', { method: 'POST', key: `room-task-${message.id}-${crypto.randomUUID()}`,
      data: { title: title.trim(), description: text.slice(0, 4000), source_message_id: message.id, ...(kind ? { kind } : {}) } });
    await load(threadId);
    return result.task;
  }
  return { load, chips, canMakeTask, makeTask, clear: () => load(null) };
}
