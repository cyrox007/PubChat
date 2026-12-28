import { nextTick, onBeforeUnmount, ref, watch } from 'vue';

// Follow the live conversation only while the reader stays near its end.
export function useConversationScroll(stream, conversationKey, messages) {
  const pinned = ref(true);
  const hasNew = ref(false);
  let observer;
  let contentObserver;
  let observed;
  let geometry;
  const measure = el => [el.clientWidth, el.clientHeight, el.scrollHeight];
  const followResize = () => {
    const el = stream.value;
    if (!el) return;
    geometry = measure(el);
    if (pinned.value) el.scrollTop = el.scrollHeight;
  };
  const scrollToLatest = async () => {
    pinned.value = true;
    hasNew.value = false;
    await nextTick();
    followResize();
  };
  const onScroll = () => {
    const el = stream.value;
    if (!el) return;
    const current = measure(el);
    // Browser reflow/rotation changes the scroll range and may dispatch scroll
    // before ResizeObserver. That is not a user choosing older messages.
    const reflow = !geometry || current.some((value, i) => value !== geometry[i]);
    geometry = current;
    if (pinned.value && reflow) {
      followResize();
      return;
    }
    pinned.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 64;
    if (pinned.value) hasNew.value = false;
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
    geometry = el ? measure(el) : undefined;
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
