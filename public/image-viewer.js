import { getLanguage, getLocale, t } from './i18n.js';
import { photoSize } from './image-composer.js';

const confirmText = 'Delete this photo? It will be removed from this room immediately and cannot be undone. Copies already saved on devices are not affected.';
const loadError = 'Could not load this photo. It may have expired, been deleted, or you no longer have access.';
const imageUrl = (base, id) => `${base}/api/v1/images/${encodeURIComponent(id)}`;
function node(tag, className, value) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (value) result.textContent = value;
  return result;
}
const expires = photo => t('Expires {0}', new Date(photo.expires_at).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' }));
const metadata = photo => `${photoSize(photo)} · ${expires(photo)}`;
const place = (icon, text) => {
  const item = node('div', 'message-image-placeholder');
  const symbol = node('span', '', icon); symbol.setAttribute('aria-hidden', 'true');
  item.append(symbol, node('span', '', t(text)));
  return item;
};

export function createImageViewer({ base, removePhoto, onRemoved, toast, openModal, canDelete, name, time }) {
  const find = id => document.getElementById(id);
  const dialog = find('image-lightbox'), image = find('lightbox-image'), save = find('lightbox-save');
  const closeButton = find('lightbox-close'), deleteButton = find('lightbox-delete');
  const confirm = find('lightbox-delete-confirm'), cancel = find('lightbox-delete-cancel'), submit = find('lightbox-delete-submit');
  const failure = find('lightbox-delete-error'), loadFailure = find('lightbox-load-error'), caption = find('lightbox-caption');
  const cache = new Map();
  let active, trigger, requestKey, deleting = false;

  function cancelDelete() {
    confirm.hidden = true;
    failure.hidden = true;
    deleteButton.focus();
  }
  function close() { if (dialog.open) dialog.close(); }
  function open(message, thumbnail) {
    const photo = message.attachments[0];
    active = message;
    trigger = thumbnail;
    requestKey = crypto.randomUUID();
    confirm.hidden = true;
    failure.hidden = true;
    const url = imageUrl(base, photo.image_id);
    find('lightbox-sender').textContent = name(message.sender_id);
    const details = find('lightbox-details'), expiry = document.createElement('span');
  expiry.className = 'photo-expiry';
  expiry.textContent = expires(photo);
  details.textContent = `${time(message.created_at)} · ${photoSize(photo)} · `;
  details.append(expiry);
    image.alt = photo.caption || t('Photo attachment');
    image.hidden = false;
    loadFailure.hidden = true;
    image.src = url;
    save.href = url;
    save.download = photo.mime === 'image/png' ? 'image.png' : 'image.jpg';
    save.hidden = false;
    deleteButton.hidden = !canDelete(message);
    caption.textContent = photo.caption ?? '';
    caption.hidden = !photo.caption;
    dialog.showModal();
    closeButton.focus();
  }
  image.addEventListener('error', () => {
    if (!dialog.open) return;
    image.hidden = save.hidden = deleteButton.hidden = true;
    caption.hidden = true;
    caption.textContent = '';
    confirm.hidden = true;
    loadFailure.hidden = false;
    loadFailure.textContent = t(loadError);
  });
  closeButton.addEventListener('click', close);
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  dialog.addEventListener('cancel', event => {
    if (!confirm.hidden) { event.preventDefault(); cancelDelete(); }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    image.removeAttribute('src');
    caption.textContent = '';
    const article = active && document.querySelector(`[data-message-id="${CSS.escape(active.id)}"]`);
    (trigger?.isConnected ? trigger : article?.querySelector('.message-image-trigger') ?? article)?.focus();
    active = trigger = null;
  });
  deleteButton.addEventListener('click', () => {
    confirm.hidden = false;
    failure.hidden = true;
    cancel.focus();
  });
  cancel.addEventListener('click', cancelDelete);
  submit.addEventListener('click', async () => {
    if (deleting || !active) return;
    const message = active;
    deleting = submit.disabled = true;
    try {
      await removePhoto(message.attachments[0].image_id, requestKey);
      if (active === message) close();
      onRemoved(message);
      toast(t('Photo deleted.'));
    } catch {
      if (active === message) { failure.textContent = t('Could not delete the photo. Try again.'); failure.hidden = false; }
    } finally { deleting = submit.disabled = false; }
  });

  function card(message) {
    const photo = message.attachments[0];
    const signature = JSON.stringify([getLanguage(), photo, canDelete(message)]);
    if (cache.get(message.id)?.signature === signature) return cache.get(message.id).element;
    const element = node('div', 'message-photo-content');
    if (photo.state === 'expired' || photo.state === 'removed') {
      element.append(photo.state === 'expired' ? place('◷', 'This photo expired after 14 days.') : place('×', 'This photo was deleted.'));
    } else {
      const url = imageUrl(base, photo.image_id);
      const button = node('button', 'message-image-trigger');
      button.type = 'button';
      button.setAttribute('aria-label', t('Open photo in full view'));
      button.style.aspectRatio = `${photo.width} / ${photo.height}`;
      const thumbnail = node('img'); thumbnail.width = photo.width; thumbnail.height = photo.height;
      thumbnail.alt = photo.caption || t('Photo attachment');
      thumbnail.loading = 'lazy'; thumbnail.decoding = 'async';
      thumbnail.src = url;
      button.append(thumbnail);
      button.addEventListener('click', () => open(message, button));
      thumbnail.addEventListener('error', async () => {
        if (!button.parentNode) return;
        const placeholder = place('!', loadError);
        placeholder.setAttribute('role', 'alert');
        element.classList.add('photo-card-unavailable');
        element.replaceChildren(placeholder);
        const recover = () => {
          const retry = node('button', 'image-action', t('Try loading again'));
          retry.type = 'button';
          retry.addEventListener('click', () => {
            cache.delete(message.id);
            element.replaceWith(card(message));
          }, { once: true });
          placeholder.append(retry);
        };
        try {
          const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
          await response.body?.cancel();
          if (response.status === 429 || response.status >= 500 || response.ok) recover();
        } catch { recover(); }
      });
      element.append(button);
      if (photo.caption) {
        const description = node('p', 'message-image-caption', photo.caption);
        description.dataset.userContent = '';
        element.append(description);
      }
      element.append(node('p', 'message-image-meta', metadata(photo)));
    }
    cache.set(message.id, { element, signature });
    return element;
  }
  function confirmFromMessage(message) {
    const key = crypto.randomUUID();
    openModal(t('Delete photo'), t(confirmText), async () => {
      await removePhoto(message.attachments[0].image_id, key);
      find('modal').close();
      onRemoved(message);
      toast(t('Photo deleted.'));
      document.querySelector(`[data-message-id="${CSS.escape(message.id)}"]`)?.focus();
    });
    find('modal-submit').textContent = t('Delete photo');
    find('modal-close').focus();
  }
  return { card, confirmFromMessage, clear() { close(); cache.clear(); },
    retain(messages) {
      const ids = new Set(messages.filter(message => message.attachments?.length).map(message => message.id));
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
      if (active && !messages.some(message => message.id === active.id && message.attachments?.[0]?.state === 'available')) close();
    }
  };
}
