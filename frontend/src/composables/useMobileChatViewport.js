import { onMounted, onBeforeUnmount, watch } from 'vue';

export function useMobileChatViewport(active) {
  const root = document.documentElement;
  let frame = 0;
  let baseline = 0;
  let previousWidth = 0;
  const clear = () => {
    root.classList.remove('pubchat-chat-viewport', 'pubchat-chat-keyboard');
    root.style.removeProperty('--pubchat-visual-height');
    root.style.removeProperty('--pubchat-visual-top');
    baseline = previousWidth = 0;
  };
  const update = () => {
    frame = 0;
    if (!active.value || !window.matchMedia('(max-width: 720px)').matches) {
      clear();
      return;
    }
    root.classList.add('pubchat-chat-viewport');
    const vp = window.visualViewport;
    const width = window.innerWidth;
    const height = vp && Math.abs(vp.scale - 1) < .02 ? vp.height : window.innerHeight;
    const top = vp && Math.abs(vp.scale - 1) < .02 ? vp.offsetTop : 0;
    if (width !== previousWidth) { baseline = 0; previousWidth = width; }
    const focused = document.activeElement?.matches('textarea, input:not([type=button]):not([type=checkbox]):not([type=radio]), [contenteditable=true]');
    if (!focused) baseline = Math.max(height, window.innerHeight);
    const keyboard = Boolean(focused) && Math.max(baseline, window.innerHeight) - height > 100;
    root.classList.toggle('pubchat-chat-keyboard', keyboard);
    root.style.setProperty('--pubchat-visual-height', Math.round(height) + 'px');
    root.style.setProperty('--pubchat-visual-top', Math.round(top) + 'px');
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  const events = [
    [window, 'resize'], [window, 'orientationchange'], [window, 'pageshow'],
    [window.visualViewport, 'resize'], [window.visualViewport, 'scroll'],
    [document, 'visibilitychange'], [document, 'focusin'], [document, 'focusout'],
  ];
  watch(active, schedule);
  onMounted(() => {
    for (const [target, event] of events) target?.addEventListener(event, schedule);
    schedule();
  });
  onBeforeUnmount(() => {
    for (const [target, event] of events) target?.removeEventListener(event, schedule);
    cancelAnimationFrame(frame);
    clear();
  });
}
