import { nextTick, onBeforeUnmount, ref, watch } from 'vue';

// Follow the live conversation only while the reader stays near its end.
export function useConversationScroll(stream, conversationKey, messages) {
  const pinned = ref(true);
  const hasNew = ref(false);
  let observer;
  let contentObserver;
  let observed;
  const scrollToLatest = async () => {
    pinned.value = true;
    hasNew.value = false;
    await nextTick();
    if (stream.value) stream.value.scrollTop = stream.value.scrollHeight;
  };
  const onScroll = () => {
    const el = stream.value;
    if (!el) return;
    pinned.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 64;
    if (pinned.value) hasNew.value = false;
  };
  const followResize = () => {
    if (pinned.value && stream.value) stream.value.scrollTop = stream.value.scrollHeight;
  };
  const observeContent = () => {
    observer?.disconnect();
    if (!stream.value || typeof ResizeObserver === 'undefined') return;
    observer = new ResizeObserver(followResize);
    observer.observe(stream.value);
    for (const child of stream.value.children) observer.observe(child);
  };
  watch(conversationKey, () => scrollToLatest(), { flush: 'sync' });
  watch(() => {
    const rows = messages() || [];
    const last = rows.at(-1);
    return [rows.length, last?.frontId || last?.uid || last?.tempId];
  }, async ([length, last], [oldLength, oldLast]) => {
    const follow = pinned.value;
    await nextTick();
    observeContent();
    if (follow && pinned.value) scrollToLatest();
    else if (length > oldLength || (length && last !== oldLast)) hasNew.value = true;
  });
  watch(stream, async (el) => {
    observed?.removeEventListener('load', followResize, true);
    observer?.disconnect();
    contentObserver?.disconnect();
    observed = el;
    el?.addEventListener('load', followResize, true);
    observeContent();
    if (el && typeof MutationObserver !== 'undefined') {
      contentObserver = new MutationObserver(() => { observeContent(); followResize(); });
      contentObserver.observe(el, { childList: true });
    }
    if (pinned.value) scrollToLatest();
  }, { flush: 'post', immediate: true });
  onBeforeUnmount(() => {
    observed?.removeEventListener('load', followResize, true);
    observer?.disconnect();
    contentObserver?.disconnect();
  });
  return { pinned, hasNew, onScroll, scrollToLatest };
}
