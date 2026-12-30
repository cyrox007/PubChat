// Matches Uvicorn 0.34.0's production WebSocket maximum (uncompressed UTF-8).
export const MAX_CHAT_WIRE_BYTES = 16 * 1024 * 1024;
export const MAX_E2EE_ENVELOPE_CIPHERTEXT_BYTES = 16_384;
const encoder = new TextEncoder();
const rejected = message => Object.assign(new Error(message), { localRejected:true });
export function checkedChatJson(message) {
  const json = JSON.stringify(message);
  if (encoder.encode(json).byteLength > MAX_CHAT_WIRE_BYTES) {
    throw rejected('Сообщение превышает 16 МБ с учётом кодирования и служебных данных. Уберите часть вложений или текста.');
  }
  return json;
}
// PostgreSQL messages.text and private_messages.text are varchar(1000).
// Count Unicode code points (not JS UTF-16 units), never silently truncate.
export function assertPlaintextTextLength(content) {
  if (typeof content !== 'string') return;
  let length=0;
  for (const character of content) {
    if (++length > 1000) throw rejected('Сообщение или подпись не должны превышать 1000 символов. Сократите текст.');
  }
}
export function assertEncryptedPayload(payload) {
  // AES-GCM tagLength=128; validate before advancing a ratchet or uploading.
  if (encoder.encode(JSON.stringify(payload)).byteLength + 16 > MAX_E2EE_ENVELOPE_CIPHERTEXT_BYTES) {
    throw rejected('Текст или описание защищённого сообщения слишком длинные. Сократите их и повторите отправку.');
  }
}
export function checkEncryptedRequest(payload) {
  return checkedChatJson(payload);
}
export const mediaFamily = type => String(type || '').startsWith('image/') ? 'image'
  : String(type || '').startsWith('video/') ? 'video'
  : String(type || '').startsWith('audio/') ? 'audio' : 'file';
export function attachmentSelectionError(files, newFile, surface) {
  if (files.length && mediaFamily(files[0].type) !== mediaFamily(newFile.type)) {
    return 'Фото, видео, аудио и документы отправляются отдельными сообщениями. Уже выбранные файлы сохранены.';
  }
  if (surface === 'space' && files.length && mediaFamily(newFile.type) === 'audio') {
    return 'В пространстве отправляйте по одному аудиофайлу. Уже выбранный файл сохранён.';
  }
  return '';
}
export const spaceWireMessage = (payload, sender) => ({
  frontId:payload.frontId, content:payload.content, content_type:payload.content_type,
  media_metadata:payload.media_metadata, sender, reply_to_uid:payload.reply_to_uid, status:'sending',
});
export const dmWireMessage = message => {
  const { attachmentFrontIds, ...wireMessage } = message;
  return { action:'send_message', ...wireMessage };
};
