const uploadMessages = Object.freeze({
  upload_type_not_allowed: 'Этот тип файла не поддерживается.',
  upload_content_mismatch: 'Содержимое файла не соответствует его формату. Выберите другой файл.',
  upload_mime_mismatch: 'Формат файла не соответствует его содержимому. Выберите другой файл.',
  upload_mime_missing: 'Не удалось определить формат файла.',
  upload_too_large: 'Файл превышает допустимый размер.',
  upload_message_too_large: 'Общий размер файлов превышает допустимый.',
  upload_too_many_files: 'Слишком много файлов в одном сообщении.',
  upload_files_missing: 'В сообщении нет файлов.',
  upload_payload_invalid: 'Не удалось прочитать файл.',
  upload_base64_invalid: 'Не удалось прочитать файл.',
  upload_data_url_invalid: 'Не удалось прочитать файл.',
  upload_encoding_not_allowed: 'Не удалось прочитать файл.',
  media_upload_rate_limited: 'Слишком много файлов отправлено подряд. Попробуйте позже.',
});
export const uploadErrorNotice = code => Object.hasOwn(uploadMessages, code) ? uploadMessages[code] : null;
