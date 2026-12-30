import { checkedChatJson, dmWireMessage, assertPlaintextTextLength } from '@/utils/chatMessageBudget';
import { uploadErrorNotice } from '@/utils/uploadErrorNotice';
import RealtimeService from '@/API/RealtimeService';
import MessengerService from '@/API/MessengerService';
import { liveDialog, mergeDialogSnapshot, sortedDialogs } from '@/utils/messengerDialogs';
import { upsertMessage, sameMessage } from '@/utils/messageIdentity.js';
import { isCanonicalDelivery } from '@/utils/messageConfirmation';
import { sendEncryptedAttachment, assertEncryptedAttachmentFits } from '@/crypto/encryptedAttachment';
import {
	decryptMessageForCurrentDevice,
	hasPeerCryptoDevices,
	hydrateConversationEnvelopes,
	sendEncryptedText,
} from '@/crypto/messengerE2EE';

// Read the backend's current conversation policy before a transmission. The
// existence of devices is not a mode decision; ordinary conversations must
// not initialize cryptography, and E2EE must never fall back to plaintext.
const confirmedConversationMode = async (peerUid) => {
	const response = await MessengerService.getConversationEncryption(peerUid);
	const policy = response.data?.encryption;
	const mode = policy?.effective_mode;
	if (!['plaintext', 'e2ee'].includes(mode)
		|| !['optional', 'disabled', 'required'].includes(policy?.system_policy)
		|| (policy.system_policy === 'required' && mode !== 'e2ee')
		|| (policy.system_policy === 'disabled' && mode !== 'plaintext')) {
		throw new Error('Не удалось подтвердить режим защиты разговора.');
	}
	return mode;
};

let messengerReconnectTimer = null;
let messengerHeartbeatTimer = null;
let messengerConnectTimer = null;
let messengerConnectionGeneration = 0;
let dialogRefreshSequence = 0;
const MAX_DIALOG_REFRESH_EVENTS = 1000;
const DIALOG_RECONCILE_DELAY_MS = 1000;
// One scheduler per store. Only an ambiguous arrival during an actual
// request can extend reconciliation; a network error cannot start a loop.
const dialogSchedulers = new WeakMap();
const dialogScheduler = state => {
    if (!dialogSchedulers.has(state)) dialogSchedulers.set(state, { timer:null, job:null });
    return dialogSchedulers.get(state);
};
const cancelDeferredDialogRefresh = scheduler => {
    if (scheduler.timer !== null) clearTimeout(scheduler.timer);
    scheduler.timer = null;
};

const clearConnectTimer = () => {
    if (messengerConnectTimer) clearTimeout(messengerConnectTimer);
    messengerConnectTimer = null;
};

const clearReconnectTimer = () => {
	if (messengerReconnectTimer) clearTimeout(messengerReconnectTimer);
	messengerReconnectTimer = null;
};

const clearHeartbeatTimer = () => {
	if (messengerHeartbeatTimer) clearInterval(messengerHeartbeatTimer);
	messengerHeartbeatTimer = null;
};

const messageKey = (message) => message?.frontId || message?.uid || null;
const mediaTypes = new Set(['image', 'video', 'audio', 'voice', 'file']);
const mediaKindForFile = (file, fallback = 'file') => {
	if (fallback === 'voice') return 'voice';
	const type = String(file?.type || '').toLowerCase();
	if (type.startsWith('image/')) return 'image';
	if (type.startsWith('video/')) return 'video';
	if (type.startsWith('audio/')) return fallback === 'voice' ? 'voice' : 'audio';
	return 'file';
};

export default {
	namespaced: true,
	state: {
		socket: null,
		isConnected: false,
		connectionState: 'idle',
		reconnectAttempt: 0,
		realtimeNotice: null,
		activeDialog: null,
		conversations: {},
		dialogIndex: {},
        dialogRefresh: null,
        dialogReconcile: false,
        dialogEpoch:0,
		notifications: [],
		onlineStatuses: {},
		statusSubscriptions: new Set(),
		pendingReadReceipts: new Set(),
	},
	getters: {
		getConversation: (state) => (userId) => state.conversations[userId] || [],
		getUnreadCount: (state) => (userId) => state.dialogIndex[userId]?.unread_count || 0,
        getDialogs: state => sortedDialogs(state.dialogIndex),
		getActiveDialog: (state) => state.activeDialog,
		isConnected: (state) => state.isConnected,
		getConnectionState: (state) => state.connectionState,
		getRealtimeNotice: (state) => state.realtimeNotice,
		getNotifications: (state) => state.notifications,
		hasUnreadNotifications: (state) => state.notifications.length > 0,
		isUserOnline: (state) => (userId) => Boolean(state.onlineStatuses[userId]),
		getOnlineStatuses: (state) => state.onlineStatuses,
	},
	mutations: {
		SET_SOCKET(state, socket) {
			state.socket = socket;
		},
		SET_CONNECTION_STATUS(state, status) {
			state.isConnected = status;
		},
		SET_CONNECTION_STATE(state, status) {
			state.connectionState = status;
		},
		SET_RECONNECT_ATTEMPT(state, attempt) {
			state.reconnectAttempt = attempt;
		},
		SET_REALTIME_NOTICE(state, notice) {
			state.realtimeNotice = notice;
		},
        SET_ACTIVE_DIALOG(state, userId) {
            state.activeDialog = userId;
            if (userId) {
                if (state.dialogIndex[userId]) state.dialogIndex[userId].unread_count = 0;
                if (state.dialogRefresh) state.dialogRefresh.readPeers[userId] = true;
            }
        },
        RESET_DIALOG_INDEX(state) {
            cancelDeferredDialogRefresh(dialogScheduler(state));
            dialogScheduler(state).job = null;
            state.dialogEpoch++;
            state.dialogIndex = {};
            state.dialogRefresh = null;
            state.dialogReconcile = false;
            state.activeDialog = null;
        },
        BEGIN_DIALOG_REFRESH(state, id) {
            state.dialogRefresh = { id, events:[], readPeers:{}, overflow:false };
        },
        APPLY_DIALOG_SNAPSHOT(state, { id, rows }) {
            if (state.dialogRefresh?.id !== id) return;
            const merged = mergeDialogSnapshot(state.dialogIndex, rows, state.dialogRefresh, state.activeDialog);
            state.dialogIndex = merged.index;
            state.dialogReconcile = merged.reconcile;
            state.dialogRefresh = null;
        },
        FAIL_DIALOG_REFRESH(state, id) {
            if (state.dialogRefresh?.id === id && (state.dialogRefresh.events.length || state.dialogRefresh.overflow)) {
                state.dialogReconcile = true;
            }
        },
        END_DIALOG_REFRESH(state, id) {
            if (state.dialogRefresh?.id === id) state.dialogRefresh = null;
        },
        ADD_MESSAGE(state, { userId, message }) {
            if (!state.conversations[userId]) state.conversations[userId] = [];
            const existing = state.conversations[userId].find(item => sameMessage(item, message));
            state.conversations[userId] = upsertMessage(state.conversations[userId], message);
            // A server-confirmed message (including an own optimistic ACK)
            // introduces/updates a dialog. Replay and uncommitted local rows
            // do not create unread counts or duplicate bootstrap deltas.
            if (!message.uid || existing?.uid || !userId) return;
            const increment = state.activeDialog !== userId && !message.isCurrentUser && !message.is_read;
            state.dialogIndex[userId] = liveDialog(state.dialogIndex[userId], userId, message, increment);
            if (state.dialogRefresh) {
                const refresh = state.dialogRefresh;
                if (refresh.events.length < MAX_DIALOG_REFRESH_EVENTS) {
                    refresh.events.push({ peer:userId, uid:message.uid, time:message.created_at || null, increment });
                } else refresh.overflow = true;
            }
            if (increment && (message.notification?.notify_in_app ?? true)) {
                state.notifications.push({
                    uid: message.uid,
                    surface: 'messenger',
                    sender: message.sender,
                    content: message.content,
                    timestamp: message.timestamp,
                    userId,
                });
            }
        },
		ADD_SPACE_NOTIFICATION(state, notification) {
			const key = notification.uid;
			if (key && state.notifications.some((item) => item.uid === key)) return;
			state.notifications.push(notification);
		},
        DISMISS_NOTIFICATION(state, uid) {
            state.notifications = state.notifications.filter((item) => item.uid !== uid);
        },
		MERGE_CONVERSATION(state, { userId, messages }) {
            if (!state.conversations[userId]) state.conversations[userId] = [];
            for (const message of messages) {
                state.conversations[userId] = upsertMessage(state.conversations[userId], message);
            }
			state.conversations[userId].sort((a, b) => {
				const left = new Date(a.created_at || a.timestamp || 0).getTime();
				const right = new Date(b.created_at || b.timestamp || 0).getTime();
				return left - right;
			});
		},
		CLEAR_NOTIFICATIONS(state) {
			state.notifications = [];
		},
		CLEAR_CONVERSATION(state, userId) {
			delete state.conversations[userId];
		},
        SET_PENDING_STATUS(state, { userId, frontId, status }) {
            const messages = state.conversations[userId] || [];
            state.conversations[userId] = messages.map((m) =>
                m.frontId === frontId && !m.uid ? { ...m, status } : m);
        },
        MARK_UNCONFIRMED(state) {
            Object.keys(state.conversations).forEach((peer) => {
                state.conversations[peer] = state.conversations[peer].map((m) =>
                    m.status === 'sending' && !m.uid ? { ...m, status: 'uncertain' } : m);
            });
        },
		MARK_MESSAGE_AS_READ(state, messageId) {
			Object.values(state.conversations).forEach((messages) => {
				const message = messages.find((item) => item.uid === messageId);
				if (message) message.is_read = true;
			});
		},
		UPDATE_ONLINE_STATUS(state, { userId, isOnline }) {
			state.onlineStatuses[userId] = isOnline;
		},
		UPDATE_STATUS_SUBSCRIPTIONS(state, { userIds, subscribe }) {
			userIds.forEach((userId) => {
				if (subscribe) state.statusSubscriptions.add(userId);
				else state.statusSubscriptions.delete(userId);
			});
		},
		CLEAR_STATUS_SUBSCRIPTIONS(state) {
			state.statusSubscriptions.clear();
		},
		ADD_PENDING_READ(state, messageId) {
			state.pendingReadReceipts.add(messageId);
		},
		REMOVE_PENDING_READ(state, messageId) {
			state.pendingReadReceipts.delete(messageId);
		},
	},
    actions: {
        hydrateDialogs({ state, commit, rootGetters, dispatch }, { deferred = false } = {}) {
            const identity = rootGetters.getUser?.uid;
            if (!identity) return Promise.resolve({superseded:true});
            const epoch = state.dialogEpoch;
            const scheduler = dialogScheduler(state);
            if (scheduler.job) return scheduler.job;
            cancelDeferredDialogRefresh(scheduler);
            const current = () => state.dialogEpoch === epoch && rootGetters.getUser?.uid === identity;
            const scheduleAfterArrival = () => {
                if (!current() || scheduler.timer !== null) return;
                scheduler.timer = setTimeout(() => {
                    scheduler.timer = null;
                    if (current() && state.dialogReconcile) {
                        // No recursive immediate read; coalesce into one delayed
                        // request. A fresh ambiguity during that request alone
                        // can reserve another delayed request.
                        void dispatch('hydrateDialogs', {deferred:true}).catch(() => {});
                    }
                }, DIALOG_RECONCILE_DELAY_MS);
            };
            const job = (async () => {
                // Initial reads allow one immediate post-event snapshot. Later
                // deferred reads are limited to one per delay, even under load.
                const limit = deferred ? 1 : 2;
                for (let pass = 0; pass < limit; pass++) {
                    const id = ++dialogRefreshSequence;
                    commit('BEGIN_DIALOG_REFRESH', id);
                    try {
                        const response = await MessengerService.getDialogs();
                        if (!current() || state.dialogRefresh?.id !== id) return {superseded:true};
                        if (response.data.status !== 'ok') throw new Error('unexpected_dialogs_response');
                        commit('APPLY_DIALOG_SNAPSHOT', {id, rows:response.data.dialogs || []});
                        if (!state.dialogReconcile) return {reconciliationPending:false};
                        if (pass + 1 === limit) scheduleAfterArrival();
                    } catch (error) {
                        if (!current()) return {superseded:true};
                        commit('FAIL_DIALOG_REFRESH', id);
                        // Keep provisional live rows; no automatic busy retry on
                        // transport failure. Next view/reconnect refresh may repair.
                        if (pass === 0 && !deferred) throw error;
                        return {reconciliationPending:true};
                    } finally {
                        commit('END_DIALOG_REFRESH', id);
                    }
                }
                return {reconciliationPending:state.dialogReconcile};
            })();
            scheduler.job = job;
            const clear = () => { if (scheduler.job === job) scheduler.job = null; };
            job.then(clear, clear);
            return job;
        },
        async connectMessenger({ commit, state, dispatch }) {
            // A foreground event and app shell may race; keep pending tickets.
            if (messengerConnectTimer
                || [WebSocket.CONNECTING, WebSocket.OPEN].includes(state.socket?.readyState)) return;
            clearReconnectTimer();
            clearHeartbeatTimer();
            clearConnectTimer();
            messengerConnectionGeneration += 1;
			const generation = messengerConnectionGeneration;
            let handshakeStage = 'ticket';

			if (state.socket) {
				try { state.socket.close(1000, 'Replacing connection'); } catch { /* noop */ }
				commit('SET_SOCKET', null);
			}

			commit('SET_CONNECTION_STATUS', false);
            commit('SET_CONNECTION_STATE', state.reconnectAttempt ? 'reconnecting' : 'connecting');

            // Safari can stall a TLS/upgrade handshake without firing onerror.
            const onHandshakeTimeout = () => {
                if (generation !== messengerConnectionGeneration) return;
                messengerConnectionGeneration += 1;
                messengerConnectTimer = null;
                const stalled = state.socket;
                commit('SET_SOCKET', null);
                commit('SET_CONNECTION_STATUS', false);
                const step = handshakeStage === 'ticket' ? 'получения разрешения на подключение'
                    : handshakeStage === 'upgrade' ? 'открытия WebSocket-канала'
                    : 'подтверждения WebSocket-сессии';
                commit('SET_REALTIME_NOTICE', {
                    type: 'warning', code: 'handshake_timeout', phase: handshakeStage,
                    message: `Превышено время ${step}. Повторяем подключение автоматически.`,
                });
                try { stalled?.close(4000, 'Connection timeout'); } catch { /* noop */ }
                dispatch('scheduleReconnect');
            };
            messengerConnectTimer = setTimeout(onHandshakeTimeout, 15000);

            // Only a terminal close from this retired socket may still affect the
            // pending recovery. Every newer connection or disconnect changes generation.
            let retiredGeneration = null;
            const isTerminalClose = event => event.code === 4003 || event.code === 1008;
            const applyTerminalClose = () => {
                messengerConnectionGeneration += 1;
                clearReconnectTimer();
                commit('SET_CONNECTION_STATE', 'restricted');
            };

            // WebKit can leave OPEN set after a suspended or failed transport.
            // Retire this generation before close (which may never be delivered).
            const recoverReadySocket = (socket) => {
                if (generation !== messengerConnectionGeneration || handshakeStage !== 'ready') return;
                retiredGeneration = ++messengerConnectionGeneration;
                clearHeartbeatTimer();
                clearConnectTimer();
                commit('SET_SOCKET', null);
                commit('SET_CONNECTION_STATUS', false);
                commit('MARK_UNCONFIRMED');
                dispatch('scheduleReconnect');
                try { socket.close(4000, 'Realtime transport interrupted'); } catch { /* noop */ }
            };

            try {
                const prepared = await RealtimeService.prepareSocket('messenger');
                handshakeStage = 'upgrade';
				if (generation !== messengerConnectionGeneration) {
					prepared.socket.close(1000, 'Stale connection');
					return;
				}

				const socket = prepared.socket;
                // Capability and ACK correlation are scoped to this socket generation.
                let heartbeatAckEnabled = false;
                let sentHeartbeatId = 0;
                let acknowledgedHeartbeatId = 0;
                let lastHeartbeatAckAt = 0;
				commit('SET_SOCKET', socket);

				socket.onopen = () => {
					if (generation !== messengerConnectionGeneration) return;
					handshakeStage = 'auth';
                    clearConnectTimer();
                    // Verification (8s), initialization (8s), ready send (5s) + margin.
                    messengerConnectTimer = setTimeout(onHandshakeTimeout, 25000);
					commit('SET_CONNECTION_STATE', 'authenticating');
					socket.send(JSON.stringify({
						type: 'auth',
						ticket: prepared.ticket,
						resume_token: state.activeDialog || null,
					}));
				};

				socket.onmessage = (event) => {
					if (generation !== messengerConnectionGeneration) return;
					try {
						const data = JSON.parse(event.data);
                        if (data.type === 'heartbeat_ack') {
                            // Only the currently outstanding probe proves this path is alive.
                            if (handshakeStage === 'ready' && heartbeatAckEnabled && sentHeartbeatId > 0
                                && data.heartbeat_id === sentHeartbeatId && acknowledgedHeartbeatId !== sentHeartbeatId) {
                                acknowledgedHeartbeatId = sentHeartbeatId;
                                lastHeartbeatAckAt = Date.now();
                            }
                            return;
                        }
						if (data.type === 'realtime_ready') {
                            handshakeStage = 'ready';
							commit('SET_CONNECTION_STATUS', true);
							commit('SET_CONNECTION_STATE', 'connected');
							commit('SET_RECONNECT_ATTEMPT', 0);
							commit('SET_REALTIME_NOTICE', null);
                            clearHeartbeatTimer();
                            clearConnectTimer();
                            const heartbeatMs = Math.max(10, data.heartbeat_seconds || 25) * 1000;
                            let lastHeartbeatAt = Date.now();
                            heartbeatAckEnabled = data.heartbeat_ack === true;
                            sentHeartbeatId = 0;
                            acknowledgedHeartbeatId = 0;
                            lastHeartbeatAckAt = lastHeartbeatAt;
                            messengerHeartbeatTimer = setInterval(() => {
                                if (generation !== messengerConnectionGeneration) return;
                                const now = Date.now();
                                // Preserve the existing local suspension/legacy-server recovery.
                                // Only a server that advertises ACK support is subject to the
                                // bounded missing-reply watchdog.
                                if (now - lastHeartbeatAt > heartbeatMs + 45000) {
                                    if (globalThis.document?.visibilityState === 'hidden') return;
                                    recoverReadySocket(socket);
                                    return;
                                }
                                lastHeartbeatAt = now;
                                if (heartbeatAckEnabled && globalThis.document?.visibilityState !== 'hidden'
                                    && now - lastHeartbeatAckAt >= 2 * heartbeatMs + 5000) {
                                    recoverReadySocket(socket);
                                    return;
                                }
                                if (socket.readyState !== WebSocket.OPEN) {
                                    recoverReadySocket(socket);
                                    return;
                                }
                                const frame = { type: 'heartbeat', action: 'heartbeat' };
                                if (heartbeatAckEnabled) {
                                    // Wrap only after years of continuous use; never emit zero.
                                    sentHeartbeatId = sentHeartbeatId % 2147483647 + 1;
                                    frame.heartbeat_id = sentHeartbeatId;
                                }
                                try { socket.send(JSON.stringify(frame)); }
                                catch { recoverReadySocket(socket); }
                            }, heartbeatMs);
							dispatch('restoreStatusSubscriptions');
							dispatch('flushPendingReadReceipts');
                            if (state.dialogReconcile) void dispatch('hydrateDialogs', {deferred:true}).catch(() => {});
							if (state.activeDialog) {
								dispatch('requestConversation', {
									otherUserId: state.activeDialog,
									requestId: `resume-${Date.now()}`,
								});
							}
							return;
						}
						dispatch('handleMessengerMessage', data);
					} catch (error) {
						console.error('Ошибка messenger realtime frame:', error);
					}
				};

				socket.onclose = (event) => {
                    if (generation !== messengerConnectionGeneration) {
                        if (retiredGeneration === messengerConnectionGeneration && state.socket === null && isTerminalClose(event)) {
                            applyTerminalClose();
                        }
                        return;
                    }
                    clearHeartbeatTimer();
                    clearConnectTimer();
                    commit('SET_SOCKET', null);
                    commit('SET_CONNECTION_STATUS', false);
                    commit('MARK_UNCONFIRMED');
                    if (handshakeStage !== 'ready') commit('SET_REALTIME_NOTICE', {
                        type: 'warning', phase: handshakeStage, code: `ws_close_${event.code}`,
                        message: event.code === 1013
                            ? 'Сервер временно не готов принять соединение. Повторяем подключение.'
                            : `WebSocket закрылся до подтверждения (код ${event.code}). Повторяем подключение.`,
                    });
                    // Client-initiated disconnect invalidates this generation.
                    // Remote normal 1000 closure is not user intent; recover it.
                    if (isTerminalClose(event)) {
                        applyTerminalClose();
                        return;
                    }
                    dispatch('scheduleReconnect');
				};

                socket.onerror = () => {
                    if (generation !== messengerConnectionGeneration) return;
                    if (handshakeStage === 'ready') recoverReadySocket(socket);
                    else commit('SET_CONNECTION_STATUS', false);
                };
			} catch (error) {
				console.error('Не удалось подготовить messenger realtime:', error);
                if (generation === messengerConnectionGeneration) {
                    clearConnectTimer();
                    commit('SET_REALTIME_NOTICE', {
                        type: 'warning', phase: handshakeStage, code: 'ticket_request_failed',
                        message: 'Не удалось подготовить WebSocket-подключение. Повторяем попытку.',
                    });
                    dispatch('scheduleReconnect');
                }
            }
        },

        scheduleReconnect({ commit, state, dispatch }) {
			clearReconnectTimer();
			const attempt = state.reconnectAttempt + 1;
			commit('SET_RECONNECT_ATTEMPT', attempt);
			commit('SET_CONNECTION_STATE', navigator.onLine ? 'reconnecting' : 'offline');
			const baseDelay = Math.min(1000 * (2 ** Math.min(attempt - 1, 5)), 30000);
            const scheduledGeneration = messengerConnectionGeneration;
            messengerReconnectTimer = setTimeout(
                () => { if (scheduledGeneration === messengerConnectionGeneration) dispatch('connectMessenger'); },
				baseDelay + Math.floor(Math.random() * 400),
			);
		},

        reconnectIfNeeded({ state, dispatch }) {
            if (state.connectionState !== 'restricted' && !state.isConnected && !messengerConnectTimer
                && state.socket?.readyState !== WebSocket.CONNECTING) {
                dispatch('connectMessenger');
            }
        },

		disconnectMessenger({ commit, state }) {
            messengerConnectionGeneration += 1;
            clearReconnectTimer();
            clearHeartbeatTimer();
            clearConnectTimer();
            if (state.socket) {
				try { state.socket.close(1000, 'Client disconnect'); } catch { /* noop */ }
			}
			commit('SET_SOCKET', null);
			commit('SET_CONNECTION_STATUS', false);
			commit('SET_CONNECTION_STATE', 'idle');
			commit('SET_RECONNECT_ATTEMPT', 0);
		},

		async handleMessengerMessage({ commit, rootGetters, state, dispatch }, data) {
			const currentUser = rootGetters.getUser;
			switch (data.type) {
				case 'private_message': {
					const decoded = data.content_type === 'e2ee'
						? await decryptMessageForCurrentDevice(data)
						: data;
					if (!currentUser?.uid || rootGetters.getUser?.uid !== currentUser.uid) return;
					const isFromCurrentUser = decoded.sender_uid === currentUser.uid;
					const otherUserId = isFromCurrentUser ? decoded.receiver_uid : decoded.sender_uid;
					commit('ADD_MESSAGE', {
						userId: otherUserId,
						message: {
							...decoded,
                            status: decoded.uid ? 'sent' : undefined,
							isCurrentUser: isFromCurrentUser,
							timestamp: new Date(decoded.created_at || Date.now()),
						},
					});
					const shouldPlaySound = decoded.notification?.play_sound
						?? (!isFromCurrentUser && state.activeDialog !== otherUserId);
					if (!isFromCurrentUser && shouldPlaySound) dispatch('playNotificationSound');
					break;
				}
                case 'space_reply_notification':
                case 'space_mention_notification': {
                    const mention = data.type === 'space_mention_notification';
                    if (mention && !data.notification_uid) break;
                    // Do not reannounce the same durable reply on the next
                    // foreground fallback poll if its realtime frame arrived.
                    const firstArrival = data.notification_uid
                        ? await dispatch('notifications/recordReplyNotice', data.notification_uid, { root: true })
                        : true;
                    // The awaited dedupe must never propagate the old user's
                    // addressed event across logout or Account switching.
                    if (!currentUser?.uid || rootGetters.getUser?.uid !== currentUser.uid) return;
                    const viewingRoom = typeof document !== 'undefined'
                        && document.visibilityState === 'visible'
                        && typeof window !== 'undefined'
                        && window.location.pathname.split('/')[1] === 'spaces'
                        && window.location.pathname.split('/')[2] === String(data.room_uid);
                    if (!viewingRoom && firstArrival) {
                        commit('ADD_SPACE_NOTIFICATION', {
                            uid: `${mention ? 'space-mention' : 'space-reply'}:${data.notification_uid || data.message_uid}`,
                            serverNotificationUid: data.notification_uid || null,
                            surface: 'space',
                            content: mention ? 'Вас упомянули в пространстве' : 'Ответили на ваше сообщение в пространстве',
                            timestamp: new Date(data.created_at || Date.now()),
                            roomUid: data.room_uid,
                        });
                        // Background OS audio comes from the browser; do not
                        // replay foreground sound in a minimized tab.
                        if (typeof document !== 'undefined'
                            && document.visibilityState === 'visible'
                            && rootGetters['notifications/spaceSound'] !== false) {
                            dispatch('playSpaceNotificationSound');
                        }
                    }
                    if (viewingRoom && data.notification_uid) {
                        // Already reading the reply: suppress a pending push
                        // without hiding the underlying room message.
                        import('@/API/NotificationService').then(({ default: NotificationService }) =>
                            NotificationService.markRead(data.notification_uid)
                        ).catch(() => {}).finally(() =>
                            dispatch('notifications/refreshUnread', null, { root: true }).catch(() => {})
                        );
                    } else {
                        dispatch('notifications/refreshUnread', null, { root: true }).catch(() => {});
                    }
                    if (typeof window !== 'undefined') {
                        window.dispatchEvent(new CustomEvent('pubchat:notifications-changed'));
                    }
                    break;
                }
				case 'space_message_notification': {
					const shouldNotify = data.notification?.notify_in_app ?? true;
					if (shouldNotify) {
						commit('ADD_SPACE_NOTIFICATION', {
							uid: `space:${data.message_uid || `${data.room_uid}:${data.created_at}`}`,
							surface: 'space',
							sender: data.sender,
							content: 'Новое сообщение в чате пространства',
							timestamp: new Date(data.created_at || Date.now()),
							roomUid: data.room_uid,
						});
					}
					if (data.notification?.play_sound ?? true) dispatch('playSpaceNotificationSound');
					break;
				}
				case 'message_read':
					commit('MARK_MESSAGE_AS_READ', data.message_uid);
					break;
				case 'conversation': {
					const hydrated = await hydrateConversationEnvelopes(data.messages || []);
					const messages = [...hydrated].reverse().map((message) => ({
						...message,
						isCurrentUser: message.sender_uid === currentUser?.uid,
						timestamp: new Date(message.created_at || Date.now()),
					}));
					commit('MERGE_CONVERSATION', { userId: data.other_user_uid, messages });
					break;
				}
				case 'status_update':
					Object.entries(data.statuses || {}).forEach(([userId, isOnline]) => {
						commit('UPDATE_ONLINE_STATUS', { userId, isOnline });
					});
					break;
				case 'ping':
					if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ type: 'pong' }));
					break;
                case 'duplicate_pending':
                    Object.keys(state.conversations).forEach((peer) => {
                        commit('SET_PENDING_STATUS', { userId: peer, frontId: data.frontId, status: 'uncertain' });
                    });
                    break;
				case 'rate_limited':
					commit('SET_REALTIME_NOTICE', { type: 'warning', message: 'Слишком много сообщений подряд. Попробуйте через несколько секунд.' });
					break;
				case 'error':
                    if (data.frontId) Object.keys(state.conversations).forEach((peer) => {
                        commit('SET_PENDING_STATUS', { userId: peer, frontId: data.frontId, status: 'error' });
                    });
					commit('SET_REALTIME_NOTICE', {
						type: data.error_type === 'dm_not_allowed' ? 'privacy' : 'error',
						message: data.error_type === 'dm_not_allowed'
							? 'Этот человек принимает личные сообщения только в выбранном им режиме общения.'
							: uploadErrorNotice(data.error_type) || 'Не удалось выполнить действие.',
					});
					break;
				default:
					break;
			}
		},

		setActiveDialog({ commit }, userId) {
			commit('SET_ACTIVE_DIALOG', userId);
		},

		async sendPrivateMessage({ state, commit, rootGetters }, messageData) {
			const contentType = messageData.content_type || 'text';
            const scope = { surface:'dm', target:messageData.receiver_uid, senderUid:messageData.sender?.uid };
			const deviceLabel = navigator.userAgentData?.platform || navigator.platform || 'Browser';
			const isText = contentType === 'text' && typeof messageData.content === 'string' && messageData.content.length > 0;
			const files = Array.isArray(messageData.media_metadata?.files) ? messageData.media_metadata.files : [];
			const isMedia = mediaTypes.has(contentType) && files.length > 0;

			const mode = await confirmedConversationMode(messageData.receiver_uid);
			if (!scope.senderUid || String(rootGetters.getUser?.uid) !== String(scope.senderUid)) {
				throw new Error('Сессия отправителя изменилась.');
			}
			if (mode === 'e2ee') {
                // Validate every descriptor before any upload or ratchet advance.
                // The ordinary WebSocket budget is irrelevant for binary HTTP.
                if (isMedia) {
                    for (let index = 0; index < files.length; index++) {
                        assertEncryptedAttachmentFits(files[index], mediaKindForFile(files[index], contentType), index === 0 ? messageData.content : '');
                    }
                }
				try {
					if (isText) {
						const result = await sendEncryptedText({
							receiverUid: messageData.receiver_uid,
							text: messageData.content,
							frontId: messageData.frontId,
							deviceLabel,
						});
						if (!result.encrypted) throw new Error(result.reason || 'e2ee_unavailable');
						if (!isCanonicalDelivery(result.response?.message, scope, messageData.frontId) || result.response.duplicate) {
							throw new Error('encrypted_delivery_unconfirmed');
						}
						return result;
					}
					if (isMedia) {
						if (!(await hasPeerCryptoDevices(messageData.receiver_uid))) throw new Error('peer_no_crypto_devices');
						const results = [];
						for (let index = 0; index < files.length; index += 1) {
							const file = files[index];
							const attachmentId = messageData.attachmentFrontIds?.[index] || (index === 0 ? messageData.frontId : crypto.randomUUID());
							const result = await sendEncryptedAttachment({
								receiverUid: messageData.receiver_uid,
								file,
								kind: mediaKindForFile(file, contentType),
								caption: index === 0 ? messageData.content : '',
								frontId: attachmentId,
								deviceLabel,
							});
							if (!isCanonicalDelivery(result.response?.message, scope, attachmentId) || result.response.duplicate) throw new Error('encrypted_delivery_unconfirmed');
							results.push(result);
						}
						return { encrypted: true, attachments: results.length };
					}
					throw new Error('e2ee_unsupported_message_type');
				} catch (error) {
                    // Text payload validation may reject before any ratchet advance.
                    // A media batch may already have partially delivered: never
                    // classify a later upload/envelope failure as a local rejection.
                    if (isText && error?.localRejected) throw error;
                    if (isMedia && error?.localRejected) error.localRejected = false;
					commit('SET_REALTIME_NOTICE', {
						type: 'error',
						message: isMedia ? 'Защищённая отправка вложения не удалась. В открытом виде файл не отправлен.' : 'Защищённая отправка не удалась. Сообщение не было отправлено без шифрования.',
					});
					throw Object.assign(error instanceof Error ? error : new Error('Защищённая отправка не подтверждена'), { retryUnsafe:true });
				}
			}

			if (state.socket?.readyState !== WebSocket.OPEN || state.connectionState !== 'connected') {
				throw new Error('Личные сообщения сейчас переподключаются');
			}
            // Only this ordinary transport serializes the complete WS frame.
            // Protected media sends above use binary HTTP plus encrypted envelopes.
            const outgoing = dmWireMessage(messageData);
            const wire = checkedChatJson(outgoing);
            assertPlaintextTextLength(outgoing.content);
            commit('ADD_MESSAGE', {
                userId: messageData.receiver_uid,
                message: {
                    ...messageData, uid: null, sender_uid: messageData.sender?.uid,
                    isCurrentUser: true, created_at: new Date().toISOString(),
                    status: 'sending', outgoing,
                },
            });
            try {
                state.socket.send(wire);
            } catch (error) {
                commit('SET_PENDING_STATUS', { userId: messageData.receiver_uid, frontId: messageData.frontId, status: 'uncertain' });
                throw error;
            }
			return { encrypted: false };
		},

        async retryPrivateMessage({ state, commit, rootGetters }, { peerUid, frontId }) {
            const pending = () => (state.conversations[peerUid] || []).find((m) => m.frontId === frontId && !m.uid);
            const original = pending();
            if (!original?.outgoing || !['error','uncertain'].includes(original.status)) return;
            if (await confirmedConversationMode(peerUid) !== 'plaintext') {
                // An old plaintext attempt must never be resent after a mode
                // change, or converted into a second delivery of uncertain text.
                throw new Error('Режим защиты изменился. Проверьте историю разговора перед новой отправкой.');
            }
            const item = pending();
            if (!item?.outgoing || !['error','uncertain'].includes(item.status)) return;
            if (!item.outgoing.sender?.uid || String(rootGetters.getUser?.uid) !== String(item.outgoing.sender.uid)) {
                throw new Error('Сессия отправителя изменилась.');
            }
            if (state.socket?.readyState !== WebSocket.OPEN || state.connectionState !== 'connected') {
                throw new Error('Диалог ещё переподключается');
            }
            const wire = checkedChatJson(item.outgoing);
            assertPlaintextTextLength(item.outgoing.content);
            commit('SET_PENDING_STATUS', { userId: peerUid, frontId, status: 'sending' });
            try {
                state.socket.send(wire);
            } catch (error) {
                commit('SET_PENDING_STATUS', { userId: peerUid, frontId, status: 'uncertain' });
                throw error;
            }
        },
		requestConversation({ state }, { otherUserId, requestId }) {
			if (state.socket?.readyState !== WebSocket.OPEN || state.connectionState !== 'connected') return;
			state.socket.send(JSON.stringify({ action: 'get_conversation', other_user_uid: otherUserId, request_id: requestId }));
		},

		markMessageAsRead({ state, commit }, messageId) {
			if (state.socket?.readyState === WebSocket.OPEN && state.connectionState === 'connected') {
				state.socket.send(JSON.stringify({ action: 'mark_message_as_read', message_uid: messageId }));
				return;
			}
			commit('ADD_PENDING_READ', messageId);
		},

		flushPendingReadReceipts({ state, commit }) {
			if (state.socket?.readyState !== WebSocket.OPEN || state.connectionState !== 'connected') return;
			[...state.pendingReadReceipts].forEach((messageId) => {
				state.socket.send(JSON.stringify({ action: 'mark_message_as_read', message_uid: messageId }));
				commit('REMOVE_PENDING_READ', messageId);
			});
		},

		playNotificationSound() {
			const audio = new Audio('/sounds/private_notification.mp3');
			audio.preload = 'auto';
			audio.play().catch(() => {});
		},

		playSpaceNotificationSound() {
			const audio = new Audio('/sounds/chat_notification.mp3');
			audio.preload = 'auto';
			audio.play().catch(() => {});
		},

		clearNotifications({ commit }) {
			commit('CLEAR_NOTIFICATIONS');
		},

		subscribeToStatuses({ commit, state }, userIds) {
			const normalized = [...new Set(userIds || [])];
			commit('UPDATE_STATUS_SUBSCRIPTIONS', { userIds: normalized, subscribe: true });
			if (state.socket?.readyState === WebSocket.OPEN && state.connectionState === 'connected') {
				state.socket.send(JSON.stringify({ action: 'subscribe_status', userIds: normalized }));
			}
		},

		unsubscribeFromStatuses({ commit, state }, userIds) {
			const normalized = [...new Set(userIds || [])];
			commit('UPDATE_STATUS_SUBSCRIPTIONS', { userIds: normalized, subscribe: false });
			if (state.socket?.readyState === WebSocket.OPEN && state.connectionState === 'connected') {
				state.socket.send(JSON.stringify({ action: 'unsubscribe_status', userIds: normalized }));
			}
		},

		restoreStatusSubscriptions({ state }) {
			if (!state.statusSubscriptions.size || state.socket?.readyState !== WebSocket.OPEN) return;
			state.socket.send(JSON.stringify({ action: 'subscribe_status', userIds: [...state.statusSubscriptions] }));
		},
	},
};
