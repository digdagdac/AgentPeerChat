import { getLocale, t } from './i18n.js';

const unsupported = 'Only static PNG or JPEG photos are supported.';
const oversized = 'This photo exceeds the 200 KiB limit. Resize it or choose a smaller PNG or JPEG.';
const damaged = 'Could not read this image file. It may be damaged or unsupported.';
const unavailable = 'Photo attachments are not enabled in this conversation.';
const maxCaption = 'Photo captions can be up to 500 bytes.';
const targetBytes = 150 * 1024;
const maxBytes = 200 * 1024;
const maxPixels = 3_000_000;
const prefix = [137, 80, 78, 71, 13, 10, 26, 10];

export const photoSize = photo => `${photo.mime === 'image/png' ? 'PNG' : 'JPEG'} · ${new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(photo.byte_length / 1024)} KiB`;

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n >>> 0;
});
const pngDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const colorChunks = { gAMA: 4, cHRM: 32, sRGB: 1, pHYs: 9 };
// The server drops these, which would change the colors or the rotation of an untouched original.
const redrawn = /^(iCCP|cICP|mDC[Vv]|cLL[Ii]|eXIf)$/;

// True when a PNG can be uploaded as it is: the server's png() check in src/image-format.ts accepts it,
// and the metadata it strips does not affect how the photo looks. Any doubt means false: re-encode instead.
export function keepsPng(bytes) {
  if (bytes.length > maxBytes || !prefix.every((value, i) => bytes[i] === value)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), seen = new Set();
  let depth, color, palette = 0, dataLength = 0, last = '';
  for (let at = 8, count = 0; at + 12 <= bytes.length && count < 4096; count++) {
    const length = view.getUint32(at), data = at + 8, end = data + length + 4;
    if (end > bytes.length) return false;
    const type = String.fromCharCode(...bytes.subarray(at + 4, data));
    let crc = 0xffffffff;
    for (let i = at + 4; i < end - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
    if (view.getUint32(end - 4) !== (crc ^ 0xffffffff) >>> 0) return false;
    if ((type === 'IHDR') !== !count || redrawn.test(type)) return false;
    if (seen.has(type) && (colorChunks[type] || type === 'PLTE' || type === 'tRNS')) return false;
    const started = seen.has('IDAT');
    if (type === 'IHDR') {
      const width = view.getUint32(data), height = view.getUint32(data + 4);
      depth = bytes[data + 8]; color = bytes[data + 9];
      if (length !== 13 || !width || !height || Math.max(width, height) > 1920 || width * height > maxPixels ||
        !pngDepths[color]?.includes(depth) || bytes[data + 10] || bytes[data + 11] || bytes[data + 12] > 1) return false;
    } else if (type === 'PLTE') {
      if (started || seen.has('tRNS') || color === 0 || color === 4 || !length || length % 3 || length > 768 ||
        (color === 3 && length / 3 > 2 ** depth)) return false;
      palette = length / 3;
    } else if (type === 'tRNS') {
      if (started || !(color === 0 && length === 2 || color === 2 && length === 6 || color === 3 && length && length <= palette)) return false;
    } else if (type === 'IDAT') {
      if ((started && last !== 'IDAT') || (color === 3 && !palette)) return false;
      if (!started) {
        const header = length < 2 ? 0 : view.getUint16(data);
        if ((header & 0x0f00) !== 0x0800 || header >> 12 > 7 || (header & 32) || header % 31) return false;
      }
      dataLength += length;
    } else if (type === 'IEND') return !length && dataLength >= 6 && end === bytes.length;
    else if (colorChunks[type]) {
      if (length !== colorChunks[type] || started || (palette && type !== 'pHYs') || (type === 'sRGB' && bytes[data] > 3) ||
        (type === 'pHYs' && bytes[data + 8] > 1) || (type === 'gAMA' && !view.getUint32(data))) return false;
    } else if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type) || ['acTL', 'fcTL', 'fdAT'].includes(type)) return false;
    seen.add(type);
    last = type;
    at = end;
  }
  return false;
}

async function readFormat(file) {
  if (file.size > 64 * 1024 * 1024) throw new Error(oversized);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (prefix.every((value, i) => bytes[i] === value) && (!file.type || file.type === 'image/png')) {
    const view = new DataView(bytes.buffer);
    for (let i = 8; i + 12 <= bytes.length;) {
      const length = view.getUint32(i), type = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
      i += length + 12;
      if (i > bytes.length) throw new Error(damaged);
      if (['acTL', 'fcTL', 'fdAT'].includes(type)) throw new Error(unsupported);
      if (type === 'IEND' && !length && i === bytes.length) return { mime: 'image/png', original: keepsPng(bytes) ? bytes : null };
    }
    throw new Error(damaged);
  }
  if (bytes[0] === 255 && bytes[1] === 216 && (!file.type || file.type === 'image/jpeg')) return { mime: 'image/jpeg' };
  throw new Error(unsupported);
}

async function encode(file, valid) {
  const { mime, original } = await readFormat(file);
  if (!valid()) return null;
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  if (original) {
    const { width, height } = bitmap;
    bitmap.close();
    return { blob: new Blob([original], { type: mime }), width, height };
  }
  const canvas = document.createElement('canvas');
  const toBlob = (format, quality) => new Promise(resolve => canvas.toBlob(resolve, format, quality));
  let best;
  try {
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height), Math.sqrt(maxPixels / (bitmap.width * bitmap.height)));
    for (let step = 0; step < 7 && valid(); step++) {
      const factor = scale * 0.8 ** step;
      const width = canvas.width = Math.max(1, Math.floor(bitmap.width * factor));
      const height = canvas.height = Math.max(1, Math.floor(bitmap.height * factor));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, width, height);
      if (mime === 'image/png') {
        const blob = await toBlob(mime);
        if (blob?.size <= targetBytes) return { blob, width, height };
        if (blob?.size <= maxBytes && !best) best = { blob, width, height };
      }
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      for (const quality of [0.88, 0.75, 0.60]) {
        if (!valid()) return null;
        const blob = await toBlob('image/jpeg', quality);
        if (blob?.size <= targetBytes) return { blob, width, height };
        if (blob?.size <= maxBytes && !best) best = { blob, width, height };
      }
    }
    if (!valid()) return null;
    if (best) return best;
    throw new Error(oversized);
  } finally { bitmap.close(); canvas.width = 0; canvas.height = 0; }
}

const uploadErrors = {
  image_too_large: oversized,
  unsupported_image: unsupported,
  invalid_image: damaged,
  invalid_caption: maxCaption,
  image_storage_full: 'Photo storage limit reached. Delete older photos or wait for 14-day expiration.',
  idempotency_conflict: 'This upload conflicted with an earlier request. Refresh the conversation and try again.'
};

export function imageComposer({ form, input, submit, update, toast, resetCaption, discardDraft, refresh, viewOlder }) {
  const attach = form.querySelector('#attach-image-button');
  const picker = form.querySelector('#image-file-input');
  const overlay = form.querySelector('#image-drop-overlay');
  const strip = form.querySelector('#composer-image-strip');
  const preview = form.querySelector('#composer-image-preview');
  const progress = form.querySelector('#composer-image-progress');
  const live = form.querySelector('#composer-image-status');
  const title = form.querySelector('#composer-image-title');
  const notes = [...strip.querySelectorAll('.image-note')];
  const remove = form.querySelector('#composer-image-remove');
  const retry = form.querySelector('#composer-image-retry');
  const action = form.querySelector('#composer-image-action');
  const error = form.querySelector('#compose-error');
  let threadId = null, enabled = false, busy = false, encodeToken = 0, depth = 0;
  let staged = null, previous = null, timer, errorKey = '', retryAt = 0;

  function showError(key = '') {
    errorKey = key;
    error.textContent = key ? t(key, new Intl.NumberFormat(getLocale(), { style: 'unit',
      unit: retryAt - Date.now() >= 60_000 ? 'minute' : 'second', unitDisplay: 'long' })
      .format(Math.max(1, Math.ceil((retryAt - Date.now()) / (retryAt - Date.now() >= 60_000 ? 60_000 : 1000))))) : '';
  }
  function clear({ caption = true } = {}) {
    encodeToken++;
    for (const photo of [staged, previous]) if (photo?.previewUrl) URL.revokeObjectURL(photo.previewUrl);
    if (caption && staged) resetCaption();
    staged = previous = null;
    retryAt = 0;
    busy = false;
    clearTimeout(timer);
    picker.value = '';
    depth = 0;
    overlay.hidden = true;
    showError();
  }
  function render(bytes) {
    attach.hidden = !enabled;
    attach.disabled = busy;
    strip.hidden = !staged;
    form.classList.toggle('with-photo', !!staged);
    if (errorKey) showError(errorKey);
    if (!staged) { preview.removeAttribute('src'); return; }
    const encoding = staged.state === 'encoding', uploading = staged.state === 'sending';
    const failed = staged.state === 'send_failed';
    strip.classList.toggle('photo-failed', failed);
    progress.hidden = !encoding && !uploading;
    preview.hidden = encoding;
    preview.alt = t('Staged photo preview');
    if (staged.previewUrl) preview.src = staged.previewUrl;
    else preview.removeAttribute('src');
    title.textContent = encoding ? t('Preparing photo and stripping metadata…') :
      uploading ? t('Uploading photo…') : `${photoSize({ mime: staged.blob.type, byte_length: staged.blob.size })} · ${staged.width}×${staged.height}`;
    for (const note of notes) note.hidden = encoding || uploading;
    remove.disabled = uploading;
    remove.setAttribute('aria-label', t(encoding ? 'Cancel photo preparation' : 'Remove attached photo'));
    remove.title = remove.getAttribute('aria-label');
    retry.hidden = !failed;
    retry.disabled = !canSend(bytes);
    action.hidden = errorKey !== uploadErrors.image_storage_full && errorKey !== uploadErrors.idempotency_conflict;
    if (!action.hidden) action.textContent = t(errorKey === uploadErrors.image_storage_full ? 'View older photos' : 'Refresh conversation');
    if (bytes > 500) showError(maxCaption);
    else if (errorKey === maxCaption) showError();
  }
  function canSend(bytes) {
    return enabled && !busy && navigator.onLine && bytes <= 500 && Date.now() >= retryAt &&
      (staged?.state === 'ready' || staged?.state === 'send_failed');
  }
  async function stage(file) {
    if (!enabled || busy) return;
    const target = threadId, token = ++encodeToken;
    const valid = () => token === encodeToken && threadId === target;
    // Typed text stays a normal draft until the photo passes validation and re-encoding.
    const first = !staged;
    if (staged?.previewUrl) previous = staged;
    staged = { state: 'encoding' };
    retryAt = 0;
    showError();
    live.textContent = t('Preparing photo and stripping metadata…');
    update();
    try {
      const result = await encode(file, valid);
      if (!valid() || !result) return;
      const hash = await crypto.subtle.digest('SHA-256', await result.blob.arrayBuffer());
      if (!valid()) return;
      const sha256 = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
      if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
      live.textContent = t(previous ? 'Replaced the staged photo with the new one.' : 'Photo ready to send');
      previous = null;
      if (first) discardDraft();
      staged = { ...result, sha256, previewUrl: URL.createObjectURL(result.blob), state: 'ready' };
    } catch (failure) {
      if (!valid()) return;
      const reason = [unsupported, oversized].includes(failure.message) ? failure.message : damaged;
      staged = previous;
      previous = null;
      showError(reason);
    }
    update();
  }
  attach.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const file = picker.files[0];
    picker.value = '';
    if (file) void stage(file);
  });
  input.addEventListener('paste', event => {
    const file = [...(event.clipboardData?.items ?? [])].find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
    if (!file) return;
    event.preventDefault();
    if (enabled) void stage(file);
    else showError(unavailable);
  });
  const panel = form.closest('.chat-panel') ?? form;
  const fileDrag = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  panel.addEventListener('dragenter', event => {
    if (!fileDrag(event)) return;
    event.preventDefault();
    depth++;
    overlay.hidden = !enabled || busy;
  });
  panel.addEventListener('dragover', event => {
    if (!fileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = enabled && !busy ? 'copy' : 'none';
  });
  panel.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
  panel.addEventListener('drop', event => {
    if (!fileDrag(event)) return;
    event.preventDefault();
    depth = 0;
    overlay.hidden = true;
    if (!enabled || busy) return;
    const files = Array.from(event.dataTransfer.files);
    const file = files.find(candidate => ['image/png', 'image/jpeg'].includes(candidate.type)) ?? files[0];
    if (files.length > 1) toast(t('Only one photo per message. Loaded the first supported image.'));
    if (file) void stage(file);
  });
  remove.addEventListener('click', () => {
    clear();
    live.textContent = t('Photo removed from composer');
    update();
    attach.focus();
  });
  retry.addEventListener('click', submit);
  action.addEventListener('click', () => errorKey === uploadErrors.image_storage_full ? viewOlder() : refresh());
  return {
    active: () => !!staged,
    sending: () => busy,
    clear, render, canSend,
    context(id, allowed) {
      if (id !== threadId || (!allowed && enabled)) clear();
      threadId = id;
      enabled = allowed;
    },
    begin(caption, replyTo) {
      if (!canSend(new TextEncoder().encode(caption).length)) return null;
      const signature = JSON.stringify([threadId, staged.sha256, staged.blob.type, caption, replyTo ?? null]);
      if (staged.signature !== signature) {
        staged.signature = signature;
        staged.key = crypto.randomUUID();
      }
      const formData = new FormData();
      formData.append('image', staged.blob, staged.blob.type === 'image/png' ? 'image.png' : 'image.jpg');
      if (caption) formData.append('caption', caption);
      if (replyTo) formData.append('reply_to', replyTo);
      const token = encodeToken;
      staged.state = 'sending'; busy = true;
      showError();
      live.textContent = t('Uploading photo…');
      update();
      return { formData, key: staged.key, token };
    },
    finish(token, failure) {
      if (token !== encodeToken || !staged) return false;
      if (!failure) { clear(); update(); return true; }
      busy = false;
      staged.state = 'send_failed';
      if (failure.code === 'idempotency_conflict') staged.signature = null;
      let key = uploadErrors[failure.code];
      if (failure.status === 401) { clear(); key = 'Your session expired. Sign in again.'; }
      if (failure.status === 403 || failure.status === 404) key = 'You do not have permission to upload photos in this conversation.';
      if (failure.status === 429) {
        retryAt = Date.now() + (failure.retryAfter || 1) * 1000;
        clearTimeout(timer);
        timer = setTimeout(() => { showError(); update(); }, retryAt - Date.now());
        key = 'Too many photo requests. Try again in {0}.';
      }
      if (failure.status === 413) key = oversized;
      if (failure.status === 415) key = unsupported;
      if (failure.status === 400 && !key) key = damaged;
      showError(key ?? 'Upload status could not be confirmed. Retry to recover safely without duplicates.');
      update();
      return true;
    }
  };
}
