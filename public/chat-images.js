import {t} from './i18n.js';

// Re-encoding (rather than uploading the file) also drops embedded GPS metadata.
// Preserve small, crisp PNGs; flatten transparency on white for JPEG fallback.
async function prepareImage(file) {
  if (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024)
    throw new Error(t('Choose a PNG, JPEG or WebP up to 20 MiB.'));
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
    const fits = data => data.startsWith('data:image/') && data.length - data.indexOf(',') - 1 <= 917504;
    let scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    for (let pass = 0; pass < 4; pass++, scale *= 0.7) {
      canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
      canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
      if (!pass && file.type === 'image/png') {
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const png = canvas.toDataURL('image/png');
        if (fits(png)) return png;
      }
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.9, 0.75]) {
        const jpeg = canvas.toDataURL('image/jpeg', quality);
        if (fits(jpeg)) return jpeg;
      }
    }
    throw new Error(t('Could not prepare this image.'));
  } finally { bitmap.close(); }
}

// Never persist bytes in drafts. A thread switch invalidates in-flight decoding.
export function imagePicker(form, input, update) {
  const picker = form.querySelector('#image-file'), attach = form.querySelector('#attach-image');
  const preview = form.querySelector('#image-preview'), thumbnail = preview.querySelector('img');
  const remove = form.querySelector('#remove-image'), error = form.querySelector('#compose-error');
  let generation = 0, image = null, pending = false;
  function clear() {
    generation++; pending = false; image = null; picker.value = '';
    preview.hidden = true; thumbnail.removeAttribute('src');
  }
  async function choose(file) {
    if (!file || attach.disabled) return;
    clear(); const current = generation;
    error.textContent = ''; pending = true; update();
    try {
      const data = await prepareImage(file);
      if (current !== generation) return;
      image = {id: crypto.randomUUID(), data};
      thumbnail.src = data; preview.hidden = false;
    } catch (e) {
      if (current === generation) error.textContent = e instanceof DOMException ? t('Could not prepare this image.') : e.message;
    } finally {
      if (current === generation) { pending = false; update(); }
    }
  }
  attach.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => choose(picker.files[0]));
  input.addEventListener('paste', event => {
    const file = Array.from(event.clipboardData?.files || []).find(item => item.type.startsWith('image/'));
    if (file) { event.preventDefault(); void choose(file); }
  });
  remove.addEventListener('click', () => { clear(); update(); input.focus(); });
  return {
    clear, get image() { return image; }, get pending() { return pending; },
    disable(value) { attach.disabled = value || pending; remove.disabled = value; }
  };
}
