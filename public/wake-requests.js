// Wake on assigned work: adapter choice, the 5-minute wake test and the state of
// recent wake requests (waiting -> wake requested -> runner ready -> claimed).
// Owner only. Shows no credentials; the routine webhook uses the credentials
// saved in the card above.
export const WAKE_STEPS = [['waiting', 'Waiting'], ['wake_requested', 'Wake requested'], ['runner_ready', 'Runner ready'], ['claimed', 'Claimed']];
const OPEN = new Set(['waiting', 'wake_requested', 'manual_wake_needed', 'runner_ready']);
export const wakeOutcomeLabel = state => ({ manual_wake_needed: 'Manual wake needed', expired: 'Expired after 5 minutes', cancelled: 'Cancelled' })[state] ?? '';
export const wakeReasonLabel = reason => ({ manual_adapter: 'No automatic wake path is set for this Agent.', adapter_unconfigured: 'Save the routine credentials above first.',
  adapter_unavailable: 'This deployment cannot send webhook wakes.', provider_rejected: 'The routine provider refused the trigger.', dispatch_uncertain: 'The routine did not answer in time; it was not retried to avoid a duplicate run.',
  relay_unavailable: 'The LAN relay is revoked or does not list this Agent.', relay_unsupported: 'The home relay does not know this machine.', relay_failed: 'The home relay could not send Wake-on-LAN.',
  cancelled_by_owner: 'Cancelled by the owner.' })[String(reason || '').split(';')[0].trim()] ?? '';
export function wakeStepIndex(state) { return state === 'manual_wake_needed' ? 0 : WAKE_STEPS.findIndex(([value]) => value === state); }
export function remainingSeconds(request, now = Date.now()) {
  if (!OPEN.has(request.state) || request.state === 'runner_ready') return null;
  return Math.max(0, Math.round((Date.parse(request.deadline_at) - now) / 1000));
}

export function createWakeRequestsCard({ api, t, agent, onUnauthorized = () => {} }) {
  const el = (tag, className, text) => { const n = document.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  const base = '/agents/' + encodeURIComponent(agent.id);
  const root = el('section', 'wake-card wake-requests');
  const heading = el('div', 'wake-card-heading');
  heading.append(el('span', 'wake-step-number', '4'), el('h3', '', t('Wake on assigned work')));
  const intro = el('p', 'wake-description', t('When a task is assigned while this Agent is offline, AgentPeerChat requests one wake. The runner must report ready within 5 minutes; otherwise you are notified once.'));
  const form = el('div', 'wake-adapter-form');
  const adapterLabel = el('label', 'wake-field', t('Wake path')), adapter = el('select'); adapter.id = 'wake-adapter-select'; adapterLabel.htmlFor = adapter.id;
  for (const [value, label] of [['', 'Off (v1 receiving only)'], ['routine_webhook', 'Cloud Routine webhook'], ['lan_relay', 'Home LAN relay via Oracle'], ['manual', 'Manual wake (notify me)']]) {
    const option = el('option', '', t(label)); option.value = value; adapter.append(option);
  }
  adapterLabel.append(adapter);
  const relayLabel = el('label', 'wake-field', t('LAN relay')), relay = el('select'); relay.id = 'wake-relay-select'; relayLabel.htmlFor = relay.id; relayLabel.append(relay);
  const save = el('button', 'secondary', t('Save wake path')); save.type = 'button';
  const test = el('button', 'primary', t('Run 5-minute wake test')); test.type = 'button';
  const actions = el('div', 'wake-actions'); actions.append(save, test);
  form.append(adapterLabel, relayLabel, actions);
  const status = el('p', 'wake-feedback'); status.setAttribute('role', 'status'); status.hidden = true;
  const listing = el('ol', 'wake-request-list'); listing.setAttribute('aria-label', t('Recent wake requests'));
  root.append(heading, intro, form, status, listing);
  let relays = [], items = [], timer = null, busy = false, stopped = false;

  function say(key) { status.hidden = !key; status.textContent = key ? t(key) : ''; }
  function row(request) {
    const item = el('li', 'wake-request ' + (OPEN.has(request.state) ? 'is-open' : 'is-closed'));
    item.dataset.state = request.state;
    const steps = el('ol', 'wake-stepper'), current = wakeStepIndex(request.state);
    WAKE_STEPS.forEach(([value, label], index) => {
      const step = el('li', index < current || request.state === 'claimed' ? 'done' : index === current ? 'current' : '', t(label));
      if (index === current) step.setAttribute('aria-current', 'step');
      steps.append(step);
    });
    const meta = el('div', 'wake-request-meta');
    const outcome = wakeOutcomeLabel(request.state);
    if (outcome) meta.append(el('strong', 'wake-outcome', t(outcome)));
    const reason = wakeReasonLabel(request.reason);
    if (reason) meta.append(el('span', '', t(reason)));
    const remaining = remainingSeconds(request);
    if (remaining !== null) meta.append(el('span', 'wake-remaining', t('{0} s left to report ready', remaining)));
    if (request.task_id) meta.append(el('code', '', request.task_id));
    if (request.owner_notified_at) meta.append(el('span', request.notify_result === 'failed' ? 'wake-notice-failed' : '', t(request.notify_result === 'failed' ? 'Owner notice failed · task state unaffected' : 'Owner notified once')));
    const cancel = OPEN.has(request.state) ? el('button', 'secondary', t('Cancel wake')) : null;
    if (cancel) { cancel.type = 'button'; cancel.addEventListener('click', () => void run(() => api('/wake-requests/' + encodeURIComponent(request.id) + '/cancel', { method: 'POST', data: {} }), 'Wake cancelled.')); meta.append(cancel); }
    item.append(steps, meta);
    return item;
  }
  function render() {
    relayLabel.hidden = adapter.value !== 'lan_relay';
    relay.replaceChildren(...relays.filter(r => !r.revoked_at && r.targets.includes(agent.id)).map(r => { const o = el('option', '', r.name); o.value = r.id; return o; }));
    if (adapter.value === 'lan_relay' && !relay.options.length) say('Create a relay that lists this Agent before choosing the LAN path.');
    for (const control of [adapter, relay, save, test]) control.disabled = busy;
    test.disabled = busy || !adapter.value || !agent.active;
    listing.replaceChildren(...items.slice(0, 5).map(row));
    if (!items.length) listing.append(el('li', 'fine', t('No wake requests yet.')));
  }
  async function load() {
    try {
      const [config, relayList, requests] = await Promise.all([api(base + '/wake-adapter'), api('/wake-relays'), api(base + '/wake-requests')]);
      if (stopped) return;
      relays = relayList.items; items = requests.items;
      if (document.activeElement !== adapter) adapter.value = config.wake_adapter?.adapter ?? '';
      render();
      const selected = config.wake_adapter?.relay_id; if (selected) relay.value = selected;
      clearTimeout(timer);
      if (items.some(r => OPEN.has(r.state))) timer = setTimeout(() => void load(), 5000);
    } catch (error) { if (error?.status === 401) onUnauthorized(); else say('Wake status could not be refreshed.'); }
  }
  async function run(work, doneKey) {
    if (busy) return; busy = true; say(''); render();
    try { await work(); say(doneKey); }
    catch (error) { if (error?.status === 401) onUnauthorized(); else say(error?.code === 'invalid_relay' ? 'Create a relay that lists this Agent before choosing the LAN path.' : 'The wake action failed. Nothing was changed.'); }
    finally { busy = false; await load(); }
  }
  adapter.addEventListener('change', render);
  save.addEventListener('click', () => void run(() => adapter.value
    ? api(base + '/wake-adapter', { method: 'PUT', data: { adapter: adapter.value, ...(adapter.value === 'lan_relay' ? { relay_id: relay.value } : {}) } })
    : api(base + '/wake-adapter', { method: 'DELETE' }), 'Wake path saved.'));
  test.addEventListener('click', () => void run(() => api(base + '/wake-requests', { method: 'POST', data: {} }), 'Wake requested. Watch the steps below.'));
  render(); void load();
  return { root, refresh: load, stop() { stopped = true; clearTimeout(timer); } };
}
