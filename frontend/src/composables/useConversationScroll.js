import { nextTick, onBeforeUnmount, ref, watch } from 'vue';

// Follow the live conversation only while the reader stays near its end.
export function useConversationScroll(stream, conversationKey, messages) {
  const pinned = ref(true);
  const hasNew = ref(false);
  let observer;
  let contentObserver;
  let observed;
  let geometry;
  let userIntentAt = -Infinity;
  let targetAnchor = null;
  const noteUserScroll = event => {
    targetAnchor = null;
    if (event.type === 'wheel' && event.deltaY >= 0) return;
    if (event.type === 'pointerdown' && (event.pointerType !== 'mouse' || event.target !== stream.value)) return;
    if (event.type === 'keydown' && (event.target !== stream.value || !['ArrowUp', 'PageUp', 'Home', ' '].includes(event.key))) return;
    userIntentAt = performance.now();
  };
  const hasUserIntent = () => performance.now() - userIntentAt < 500;
  const distanceFromEnd = el => el.scrollHeight - el.scrollTop - el.clientHeight;
  const intentEvents = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
  const measure = el => [el.clientWidth, el.clientHeight, el.scrollHeight];
  const placeTarget = (el, element) => {
    const delta = element.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight,
      el.scrollTop + delta - Math.max(0, (el.clientHeight - element.getBoundingClientRect().height) / 2)));
  };
  const followResize = () => {
    const el = stream.value;
    if (!el) return;
    geometry = measure(el);
    if (targetAnchor && el.contains(targetAnchor)) {
      // Late font/media layout and browser focus scrolling must not move the
      // newly opened reply out of view. Release on any explicit user scroll.
      const bounds = targetAnchor.getBoundingClientRect(), viewport = el.getBoundingClientRect();
      if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) placeTarget(el, targetAnchor);
      return;
    }
    if (pinned.value && hasUserIntent() && distanceFromEnd(el) > 64) {
      pinned.value = false;
      return;
    }
    if (pinned.value) el.scrollTop = el.scrollHeight;
  };
  const scrollToLatest = async () => {
    targetAnchor = null;
    userIntentAt = -Infinity;
    pinned.value = true;
    hasNew.value = false;
    await nextTick();
    followResize();
  };
  const scrollToMessage = element => {
    const el = stream.value;
    if (!el || !element || !el.contains(element)) return;
    pinned.value = false;
    hasNew.value = false;
    userIntentAt = -Infinity;
    targetAnchor = element;
    element.focus({ preventScroll: true });
    placeTarget(el, element);
    // WebKit can finish native focus scrolling after the Vue render tick.
    requestAnimationFrame(() => { if (targetAnchor === element) followResize(); });
  };
  const onScroll = () => {
    const el = stream.value;
    if (!el) return;
    const current = measure(el);
    // Browser reflow/rotation changes the scroll range and may dispatch scroll
    // before ResizeObserver. That is not a user choosing older messages.
    const reflow = !geometry || current.some((value, i) => value !== geometry[i]);
    geometry = current;
    if (targetAnchor && el.contains(targetAnchor)) { followResize(); return; }
    if (pinned.value && reflow && !hasUserIntent()) {
      followResize();
      return;
    }
    pinned.value = distanceFromEnd(el) <= 64;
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
    if (follow && pinned.value) followResize();
    if (!pinned.value && (length > oldLength || (length && last !== oldLast))) hasNew.value = true;
  });
  watch(stream, async (el) => {
    if (targetAnchor && !el?.contains(targetAnchor)) targetAnchor = null;
    observed?.removeEventListener('load', followResize, true);
    for (const event of intentEvents) observed?.removeEventListener(event, noteUserScroll);
    observer?.disconnect();
    contentObserver?.disconnect();
    observed = el;
    geometry = el ? measure(el) : undefined;
    el?.addEventListener('load', followResize, true);
    for (const event of intentEvents) el?.addEventListener(event, noteUserScroll, { passive: true });
    observeContent();
    if (el && typeof MutationObserver !== 'undefined') {
      contentObserver = new MutationObserver(() => { observeContent(); followResize(); });
      contentObserver.observe(el, { childList: true });
    }
    if (pinned.value) scrollToLatest();
  }, { flush: 'post', immediate: true });
  onBeforeUnmount(() => {
    targetAnchor = null;
    observed?.removeEventListener('load', followResize, true);
    for (const event of intentEvents) observed?.removeEventListener(event, noteUserScroll);
    observer?.disconnect();
    contentObserver?.disconnect();
  });
  return { pinned, hasNew, onScroll, scrollToLatest, scrollToMessage };
}
