<template>
  <article class="message" :class="[message.isCurrentUser ? 'sent' : 'received', { deleted: isDeleted }]" :data-message-id="message.uid" :data-is-read="message.is_read" :data-is-current-user="message.isCurrentUser">
    <div v-if="replyContext" class="reply-preview">
      <div class="reply-header"><i class="fas fa-reply"></i><span>{{ replyContext.sender?.name || replyContext.sender?.username || 'Пользователь' }}</span><time>{{ replyTime }}</time></div>
      <div class="reply-content">{{ truncate(replyContext.content, 70) }}</div>
    </div>
    <div class="message-body">
      <p v-if="isDeleted" class="deleted-copy"><i class="far fa-trash-can"></i> Сообщение удалено</p>
      <p v-else-if="textTypes.has(message.content_type)" class="message-text" :class="{ 'locked-copy': message.e2ee_locked }">{{ message.content }}</p>
      <MediaMessage v-else-if="mediaTypes.has(message.content_type)" :kind="message.content_type" :metadata="message.media_metadata || {}" :content="message.content || ''" />
      <p v-if="!isDeleted && message.content && !textTypes.has(message.content_type)" class="media-caption">{{ message.content }}</p>
    </div>
    <MessageActions v-if="message.uid && !isDeleted" surface="messenger" :message="message" :is-own="Boolean(message.isCurrentUser)" />
    <footer class="message-meta">
      <span v-if="!isDeleted" class="transport-state" :class="message.encrypted ? 'transport-state--e2ee' : 'transport-state--plaintext'" :title="transportTitle">
        <i :class="message.encrypted ? 'fas fa-lock' : 'fas fa-lock-open'"></i>
        <span class="transport-label">{{ message.encrypted ? 'E2EE' : 'Обычный' }}</span>
      </span>
      <time class="message-time">{{ formatTime(message.created_at) }}</time>
      <span v-if="message.media_metadata?.edited_at" class="edited-label">изменено</span>
      <span v-if="message.isCurrentUser" class="read-state" :title="deliveryLabel"><i :class="message.status === 'sending' ? 'fas fa-spinner fa-spin' : ['uncertain','error'].includes(message.status) ? 'fas fa-exclamation-circle' : message.is_read ? 'fas fa-check-double' : 'fas fa-check'"></i></span>
      <button v-if="message.isCurrentUser && !message.uid && ['uncertain','error'].includes(message.status)" type="button" class="message-retry" @click="emit('retry', message.frontId)">Повторить</button>
    </footer>
  </article>
</template>

<script setup>
import { computed } from 'vue';
const emit = defineEmits(['retry']);
import MediaMessage from '@/components/Message/MediaMessage.vue';
import MessageActions from '@/components/Message/MessageActions.vue';
import { formatUTCDate } from '@/utils/dateFormatter';

const props=defineProps({message:{type:Object,required:true}});
const mediaTypes=new Set(['image','video','audio','voice','file']);
const textTypes=new Set(['text','e2ee']);
const isDeleted=computed(()=>props.message.content_type==='deleted');
const deliveryLabel=computed(()=>props.message.status==='sending'?'Отправляется':props.message.status==='uncertain'?'Подтверждение не получено':props.message.status==='error'?'Отправка отклонена':props.message.is_read?'Прочитано':props.message.uid?'Сохранено на сервере':'Ожидает подтверждения');
const replyContext=computed(()=>props.message.reply_to||props.message.media_metadata?.reply_to||null);
const transportTitle=computed(()=>props.message.encrypted
  ? (props.message.e2ee_locked ? 'E2EE: ключ этого сообщения недоступен на текущем устройстве' : 'Это сообщение отправлено со сквозным шифрованием')
  : 'Это сообщение отправлено в обычном режиме Messenger');
const truncate=(text,length)=>String(text||'').length>length?`${String(text).slice(0,length)}…`:String(text||'');
const formatTime=value=>formatUTCDate(value,{showSeconds:false,showDate:false});
const replyTime=computed(()=>replyContext.value?.created_at?formatUTCDate(replyContext.value.created_at,{showSeconds:false,showDate:false}):'');
</script>

<style scoped>
.message{width:fit-content;max-width:min(76%,680px);margin:.14rem 0}.message.sent{margin-left:auto}.message.received{margin-right:auto}.message.deleted{opacity:.82}.message-body{min-width:0;padding:.45rem .62rem;border:1px solid var(--ui-border);border-radius:16px;text-align:left;box-shadow:var(--ui-shadow-sm)}.message.sent .message-body{background:var(--sent-message-bg);color:var(--sent-message-text);border-color:color-mix(in srgb,var(--ui-primary) 24%,var(--ui-border))}.message.received .message-body{background:var(--received-message-bg);color:var(--received-message-text)}.message-text,.media-caption{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.34}.message-text{font-size:.93rem}.message-text.locked-copy{color:var(--ui-text-muted);font-style:italic}.media-caption{margin-top:.35rem;font-size:.84rem}.deleted-copy{display:flex;align-items:center;gap:.35rem;margin:0;color:var(--ui-text-muted);font-size:.8rem;font-style:italic}.message-meta{display:flex;align-items:center;gap:.32rem;min-height:17px;margin-top:.04rem;padding:0 .2rem;color:var(--ui-text-subtle)}.message.sent .message-meta{justify-content:flex-end}.message-time,.read-state,.edited-label{font-size:.64rem}.edited-label{font-style:italic}.read-state{color:var(--ui-primary)}.transport-state{display:inline-flex;align-items:center;gap:.16rem;font-size:.6rem;font-weight:700}.transport-state i{font-size:.55rem}.transport-state--e2ee{color:var(--ui-success)}.transport-state--plaintext{color:var(--ui-text-subtle)}
.reply-preview{margin-bottom:.28rem;padding:.32rem .48rem;border-left:3px solid var(--ui-primary);border-radius:0 8px 8px 0;background:var(--ui-surface-muted)}.reply-header{display:flex;align-items:center;gap:.3rem;color:var(--ui-primary);font-size:.68rem;font-weight:700}.reply-header time{margin-left:auto;color:var(--ui-text-subtle);font-weight:400}.reply-content{margin-top:.1rem;color:var(--ui-text-muted);font-size:.75rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media(max-width:680px){.message{max-width:89%;margin:.08rem 0}.message-body{padding:.36rem .5rem;border-radius:14px;box-shadow:none}.message-text{font-size:.89rem;line-height:1.3}.message-meta{min-height:15px}.transport-label{display:none}}
</style>
<style scoped>
.message-retry { border:1px solid var(--ui-border); border-radius:8px; padding:.25rem .4rem; background:var(--ui-surface); color:var(--ui-text); cursor:pointer; font-size:.72rem; }
</style>
