/**
 * Present only newly received foreground events. When a person already sees the
 * exact conversation, its new message is the feedback: never duplicate an alert.
 * Hidden/background pages use the operating system Push channel instead.
 */
export const isViewingNotificationTarget = (notice, routeName, roomUid, activeDialog) => (
    (notice?.surface === 'space'
        && String(routeName || '').startsWith('space')
        && String(roomUid || '') === String(notice.roomUid || ''))
    || (notice?.surface === 'messenger'
        && routeName === 'messenger'
        && activeDialog === notice.userId)
);

export const shouldShowForegroundNotice = (
    notice, { visibilityState, routeName, roomUid, activeDialog },
) => Boolean(
    notice?.uid
    && visibilityState === 'visible'
    && routeName !== 'notifications'
    && !isViewingNotificationTarget(notice, routeName, roomUid, activeDialog)
);

// Both addressed Space events use the same opaque recipient-only destination.
export const isAddressedSpaceKind = kind => kind === 'space_reply' || kind === 'space_mention';
export const isAddressedSpaceNotice = notice => Boolean(
    notice?.uid?.startsWith('space-reply:') || notice?.uid?.startsWith('space-mention:')
);
export const addressedSpaceNoticeLocation = notice => isAddressedSpaceNotice(notice)
    ? (notice.serverNotificationUid ? spaceReplyLocation(notice.roomUid, notice.serverNotificationUid) : { name: 'notifications' })
    : spaceReplyLocation(notice.roomUid, null);

// Opaque durable notification reference; never trust a client-supplied message UID.
export const spaceReplyLocation = (roomUid, notificationUid) => ({
    name: 'space', params: { uid: roomUid },
    ...(notificationUid ? { query: { reply: notificationUid } } : {}),
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validUuid = value => typeof value === 'string' && uuid.test(value);

// Login preserves a validated opaque reply pair only, not a general return URL.
export function spaceReplyLoginQuery(route) {
    if (route.name === 'notifications') return { replyInbox: '1' };
    return route.name === 'space' && validUuid(route.params?.uid) && validUuid(route.query?.reply)
        ? { replyRoom: route.params.uid, reply: route.query.reply } : {};
}
export function spaceReplyAfterLogin(query) {
    return validUuid(query?.replyRoom) && validUuid(query?.reply)
        ? spaceReplyLocation(query.replyRoom, query.reply)
        : query?.replyInbox === '1' ? { name: 'notifications' } : null;
}
