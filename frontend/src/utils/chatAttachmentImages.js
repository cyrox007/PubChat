// The public upload API accepts these raster signatures, not HEIF containers.
export const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_CHAT_FILES = 10;
// Reserve room for Base64 expansion and metadata within 16 MiB WS messages.
// The exact serialized check also covers text, duplicated voice data and fields.
export const MAX_CHAT_TOTAL_BYTES = 11 * 1024 * 1024;
export const HEIF_TYPES = ['image/heic', 'image/heif'];
const rasterExtensions = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
const MAX_DECODE_PIXELS = 50_000_000; // includes a 48MP iPhone original
const unreadable = 'Не удалось прочитать изображение. Выберите JPEG или PNG.';
const heifUnreadable = 'Не удалось преобразовать HEIC/HEIF. Выберите JPEG или PNG.';
const ascii = (bytes, start, count) => String.fromCharCode(...bytes.slice(start, start + count));

export async function rasterMatches(blob) {
  const h = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  switch (blob.type) {
    case 'image/jpeg': return h[0] === 255 && h[1] === 216 && h[2] === 255;
    case 'image/png': return [137,80,78,71,13,10,26,10].every((v,i) => h[i] === v);
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(ascii(h, 0, 6));
    case 'image/webp': return ascii(h, 0, 4) === 'RIFF' && ascii(h, 8, 4) === 'WEBP';
    default: return false;
  }
}

// HEIF metadata is inspected before native decode. Fail closed on missing,
// unsupported, oversized or malformed item spatial extents. No JS HEIF decoder.
export async function boundedHeif(file) {
  if (!file.size || file.size > MAX_CHAT_FILE_BYTES) return false;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  let brand = false, dimensions = 0, pixels = 0, boxes = 0;
  const validBrands = ['heic','heix','hevc','hevx','heim','heis','hevm','hevs','mif1','msf1'];
  function scan(start, end, parents) {
    for (let cursor = start; cursor < end;) {
      if (++boxes > 4096 || end - cursor < 8) return false;
      const size = view.getUint32(cursor), name = ascii(bytes, cursor + 4, 4);
      if (size < 8 || size > end - cursor) return false; // no extended/unbounded sizes
      const body = cursor + 8, next = cursor + size;
      if (!parents.length && name === 'ftyp') {
        if (size < 16 || (size - 16) % 4) return false;
        brand ||= validBrands.includes(ascii(bytes, body, 4));
        for (let j = body + 8; j < next; j += 4) brand ||= validBrands.includes(ascii(bytes, j, 4));
      } else if ((!parents.length && name === 'meta') || (parents === 'meta' && name === 'iprp') || (parents === 'meta/iprp' && name === 'ipco')) {
        const offset = name === 'meta' ? 4 : 0;
        if (body + offset > next || !scan(body + offset, next, parents ? `${parents}/${name}` : name)) return false;
      } else if (parents === 'meta/iprp/ipco' && name === 'ispe') {
        if (size !== 20 || view.getUint32(body) !== 0) return false;
        const w = view.getUint32(body + 4), h = view.getUint32(body + 8);
        if (!w || !h || w > 16384 || h > 16384 || w * h > MAX_DECODE_PIXELS) return false;
        pixels += w * h;
        if (++dimensions > 256 || pixels > MAX_DECODE_PIXELS * 2) return false;
      }
      cursor = next;
    }
    return true;
  }
  return scan(0, bytes.length, '') && brand && dimensions > 0;
}

async function nativeHeif(file) {
  if (!await boundedHeif(file)) throw new Error(heifUnreadable);
  const url = URL.createObjectURL(file);
  let image, timer;
  try {
    image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      timer = setTimeout(reject, 15000);
      image.src = url;
    });
    const w = image.naturalWidth, h = image.naturalHeight;
    if (!w || !h || w > 16384 || h > 16384 || w * h > MAX_DECODE_PIXELS) throw new Error(heifUnreadable);
    const scale = Math.min(1, 1600 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error(heifUnreadable);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob) throw new Error(heifUnreadable);
    return blob;
  } catch { throw new Error(heifUnreadable); }
  finally {
    clearTimeout(timer);
    if (image) { image.onload = null; image.onerror = null; image.removeAttribute('src'); }
    URL.revokeObjectURL(url);
  }
}

// Compression is an optimization, not a prerequisite for sending a
// signature-validated raster. Bound the worker and any library fallback;
// prepareChatImage still validates size/MIME before retaining the original.
export async function compressChatRasterWithinBudget(file, compressor, libURL, timeoutMs = 8000) {
  const controller = new AbortController();
  let timer;
  try {
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('image_compression_timeout');
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    return await Promise.race([
      Promise.resolve().then(() => compressor(file, {
        maxSizeMB: 1, maxWidthOrHeight: 1600, useWebWorker: true,
        fileType: 'image/webp', libURL, signal: controller.signal,
      })),
      expired,
    ]);
  } finally { clearTimeout(timer); }
}

export async function prepareChatImage(file, compress, decodeHeif = nativeHeif) {
  if (!file.size || file.size > MAX_CHAT_FILE_BYTES) throw new Error('Файл превышает допустимый размер 10 МБ или пуст.');
  const heif = HEIF_TYPES.includes(file.type);
  let result;
  if (heif) {
    try { result = await decodeHeif(file); } catch { throw new Error(heifUnreadable); }
  }
  else {
    if (!await rasterMatches(file)) throw new Error(unreadable);
    try { result = await compress(file); } catch { result = file; }
    // Canvas may silently produce PNG instead of requested WebP. Trust only
    // the actual MIME and matching signature; preserve a validated original.
    if (!result || !result.size || result.size > MAX_CHAT_FILE_BYTES || !await rasterMatches(result)) result = file;
  }
  if (!result?.size || result.size > MAX_CHAT_FILE_BYTES || !await rasterMatches(result) || (heif && !['image/jpeg','image/png','image/webp'].includes(result.type))) throw new Error(heif ? heifUnreadable : unreadable);
  const extension = rasterExtensions[result.type];
  return new File([result], file.name.replace(/\.[^.]+$/, '') + extension, {type: result.type});
}
