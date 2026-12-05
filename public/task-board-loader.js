// Resilient loader for the Tasks view so it never renders blank on module/init failure.

export function createTaskBoardHost({
  root,
  t = s => s,
  loadModule = specifier => import(specifier),
  reload = () => location.reload(),
  createOptions = {}
}) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  let instance = null;
  let loading = null;
  let loadError = null;
  let loadAttempts = 0;
  let active = false;
  let realtimeConnected = false;
  let pendingOpen = null;

  function renderFallback() {
    if (!root) return;
    root.replaceChildren();
    const back = el('button', 'text-button tb-back-chats', t('Back to chats'));
    back.type = 'button';
    back.addEventListener('click', () => createOptions.onBack?.());

    const header = el('header', 'tb-header tb-fallback-header');
    const titleWrap = el('div', 'tb-fallback-title');
    titleWrap.append(el('h1', '', t('Tasks')));
    header.append(titleWrap);

    if (loadError) {
      const card = el('section', 'tb-banner tb-banner-error');
      card.setAttribute('role', 'alert');
      const detail = loadError.message && loadError.message !== t('Could not load Tasks.')
        ? loadError.message
        : t('Check your connection or reload the app, then try again.');
      card.append(
        el('h2', '', t('Could not load Tasks.')),
        el('p', 'fine', detail)
      );
      const actions = el('div', 'tb-btn-row');
      const retry = el('button', 'secondary tb-retry-btn', t('Retry'));
      retry.type = 'button';
      retry.addEventListener('click', () => { void load({ retry: true }); });
      const reloadBtn = el('button', 'secondary', t('Reload app'));
      reloadBtn.type = 'button';
      reloadBtn.addEventListener('click', () => reload());
      actions.append(retry, reloadBtn);
      card.append(actions);
      root.append(back, header, card);
    } else {
      const status = el('p', 'tb-empty', t('Loading tasks…'));
      status.setAttribute('role', 'status');
      root.append(back, header, status);
    }
  }

  function failWith(error) {
    instance = null;
    loadError = error instanceof Error ? error : new Error(String(error || t('Could not load Tasks.')));
    if (active) renderFallback();
  }

  async function load({ retry = false } = {}) {
    if (instance) return instance;
    if (loading) {
      if (active) renderFallback();
      return loading;
    }
    if (retry) {
      loadError = null;
      loadAttempts++;
    }
    if (active) renderFallback();
    const specifier = loadAttempts > 0 ? `./task-board.js?retry=${loadAttempts}-${Date.now()}` : './task-board.js';
    loading = (async () => {
      try {
        const mod = await loadModule(specifier);
        if (typeof mod?.createTaskBoard !== 'function') {
          throw new Error(t('Task board module is unavailable.'));
        }
        const created = mod.createTaskBoard({ ...createOptions, root, t });
        created.setRealtimeState?.(realtimeConnected);
        instance = created;
        loadError = null;
        if (active) {
          instance.start();
          if (pendingOpen) {
            const target = pendingOpen;
            pendingOpen = null;
            if (target.kind === 'task') instance.openTask(target.id);
            else if (target.kind === 'goal') instance.openGoal(target.id);
          }
        }
        return instance;
      } catch (error) {
        failWith(error);
        return null;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  return {
    start() {
      active = true;
      if (instance) {
        try {
          instance.start();
          if (root && root.childElementCount === 0) failWith(new Error(t('Could not render Tasks.')));
        } catch (error) {
          failWith(error);
        }
      } else {
        void load({ retry: Boolean(loadError) });
      }
    },
    stop() {
      active = false;
      pendingOpen = null;
      try { instance?.stop(); } catch {}
    },
    reset() {
      active = false;
      pendingOpen = null;
      try { instance?.reset(); } catch {}
    },
    refreshBadge() {
      if (instance) return instance.refreshBadge();
      return load().then(board => board?.refreshBadge());
    },
    onRealtimeEvent() { try { instance?.onRealtimeEvent(); } catch {} },
    setRealtimeState(connected) {
      realtimeConnected = Boolean(connected);
      try { instance?.setRealtimeState(connected); } catch {}
    },
    availabilityChanged() { try { instance?.availabilityChanged(); } catch {} },
    openTask(id) {
      if (instance) {
        try { instance.openTask(id); } catch (error) { failWith(error); }
      } else {
        pendingOpen = { kind: 'task', id };
        void load({ retry: Boolean(loadError) });
      }
    },
    openGoal(id) {
      if (instance) {
        try { instance.openGoal(id); } catch (error) { failWith(error); }
      } else {
        pendingOpen = { kind: 'goal', id };
        void load({ retry: Boolean(loadError) });
      }
    },
    render() {
      if (instance) {
        try {
          instance.render();
          if (active && root && root.childElementCount === 0) failWith(new Error(t('Could not render Tasks.')));
        } catch (error) {
          failWith(error);
        }
      } else if (active) {
        renderFallback();
      }
    }
  };
}
