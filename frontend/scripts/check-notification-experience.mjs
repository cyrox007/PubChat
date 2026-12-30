import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    isViewingNotificationTarget,
    shouldShowForegroundNotice, spaceReplyLocation, spaceReplyLoginQuery, spaceReplyAfterLogin, isAddressedSpaceKind, addressedSpaceNoticeLocation,
} from '../src/utils/notificationAttention.js';

const spaceReply = { uid: 'space-reply:1', surface: 'space', roomUid: 'room-1' };
const dm = { uid: 'messenger:1', surface: 'messenger', userId: 'peer-1' };
const visible = { visibilityState: 'visible', routeName: 'people', roomUid: null, activeDialog: null };

assert.equal(shouldShowForegroundNotice(spaceReply, visible), true,
    'Reply to my Space message must alert from other sections');
assert.equal(shouldShowForegroundNotice(spaceReply, {
    ...visible, routeName: 'space', roomUid: 'room-1',
}), false, 'Visible quoted Space should not duplicate its message');
assert.equal(shouldShowForegroundNotice(spaceReply, {
    ...visible, routeName: 'space', roomUid: 'room-2',
}), true, 'Different Space must still alert');
assert.equal(shouldShowForegroundNotice(spaceReply, {
    ...visible, visibilityState: 'hidden',
}), false, 'Background page uses Web Push, not in-app toast');
assert.equal(shouldShowForegroundNotice(spaceReply, {
    ...visible, routeName: 'notifications',
}), false, 'Already reading Activity');
assert.equal(shouldShowForegroundNotice(dm, visible), true);
assert.equal(isViewingNotificationTarget(dm, 'messenger', null, 'peer-1'), true);
assert.equal(shouldShowForegroundNotice(dm, {
    ...visible, routeName: 'messenger', activeDialog: 'peer-1',
}), false, 'Do not interrupt the visible DM');
assert.equal(shouldShowForegroundNotice(dm, {
    ...visible, routeName: 'messenger', activeDialog: 'peer-2',
}), true);

assert.deepEqual(spaceReplyLocation('room-1', 'notice-1'), {name:'space', params:{uid:'room-1'}, query:{reply:'notice-1'}});
assert.deepEqual(spaceReplyLocation('room-1', null), {name:'space', params:{uid:'room-1'}});
assert.equal(isAddressedSpaceKind('space_mention'),true);
assert.deepEqual(addressedSpaceNoticeLocation({uid:'space-mention:1',roomUid:'room-1',serverNotificationUid:'notice-1'}),spaceReplyLocation('room-1','notice-1'));
assert.deepEqual(addressedSpaceNoticeLocation({uid:'space-mention:1',roomUid:'room-1'}),{name:'notifications'});

const room = '11111111-1111-4111-8111-111111111111';
const notice = '22222222-2222-4222-8222-222222222222';
assert.deepEqual(spaceReplyLoginQuery({name:'space',params:{uid:room},query:{reply:notice}}), {replyRoom:room,reply:notice});
assert.deepEqual(spaceReplyAfterLogin({replyRoom:room,reply:notice}), spaceReplyLocation(room,notice));
assert.deepEqual(spaceReplyLoginQuery({name:'notifications'}),{replyInbox:'1'});
assert.deepEqual(spaceReplyAfterLogin({replyInbox:'1'}),{name:'notifications'});
for (const query of [{replyRoom:room,reply:[notice]}, {replyRoom:'//evil.test',reply:notice}, {redirect:'https://evil.test'}]) {
    assert.equal(spaceReplyAfterLogin(query),null);
}


const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = source('../src/App.vue');
const webPush = source('../public/service-worker.js');
const notificationView = source('../src/views/NotificationsView.vue');
const store = source('../src/stores/notifications.js');
const toast = source('../src/components/Notifications/MessageNotifications.vue');
const messenger = source('../src/stores/messenger.js');

assert.match(app, /handleServiceWorkerNotification/,
    'Focused PWA push must reach the foreground shell when socket is down');
assert.match(webPush, /pubchat:push-received/,
    'Service Worker must forward suppressed focused push to the app');
assert.match(toast, /deep: true/,
    'Vuex in-place notification pushes must trigger the toast observer');
assert.doesNotMatch(app, /<ReplyNotifications\s*\/>/,
    'Do not mount the old duplicate notification overlay');
assert.match(notificationView, /isAddressedSpaceKind\(item\.kind\)\s*\? \(item\.uid \? spaceReplyLocation\(item\.context_space_uid, item\.uid\)/,
    'Direct reply or mention must pass the durable recipient notification');
assert.match(toast, /addressedSpaceNoticeLocation\(notice\)/,
    'Foreground addressed events use the opaque target, missing UID goes inbox');
assert.match(store, /POLL_INTERVAL_MS = 30000/,
    'Foreground fallback updates should run within a reasonable interval');
assert.match(store, /dispatch\('pollInbox'\)/,
    'The foreground fallback should read the durable inbox instead of writing reminders');
assert.match(store, /NotificationService\.list\(\{ limit: 50 \}\)/,
    'Foreground recovery must read the first-party personal notification ledger');
assert.match(store, /observedReplyIds !== null/,
    'Historical unread must be primed silently rather than reannounced');
assert.match(messenger, /serverNotificationUid: data\.notification_uid/,
    'Realtime reply should retain the durable notification ID for read receipts');

assert.match(messenger, /if \(!viewingRoom && firstArrival\)/,
    'Duplicate frames or an already-observed inbox event must not produce another toast or sound');
assert.match(store, /if \(seen.has\(uid\)\) return false;/,
    'The same opaque notice is remembered before the first snapshot too');
console.log('Foreground/web push Space and DM notification regression guard passed');
