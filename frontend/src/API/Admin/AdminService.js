import $api from '@/API';

export default class AdminService {
	static getMediaQuota(accountUid, signal) {
		const path = accountUid ? '/accounts/' + encodeURIComponent(accountUid) : '/default';
		return $api.get('/admin/media-quota' + path, { signal });
	}

	static updateMediaQuota(accountUid, payload, signal) {
		const path = accountUid ? '/accounts/' + encodeURIComponent(accountUid) : '/default';
		return $api.patch('/admin/media-quota' + path, payload, { signal });
	}

	static spaceCategories() {
		return $api.get('/admin/space-categories');
	}

	static createSpaceCategory(payload) {
		return $api.post('/admin/space-categories', payload);
	}

	static updateSpaceCategory(slug, payload) {
		return $api.patch(`/admin/space-categories/${encodeURIComponent(slug)}`, payload);
	}

	static spaceCategoryAudit() {
		return $api.get('/admin/space-categories/audit');
	}

	static async getDashboardStats() {
		return $api.get('/admin/dashboard/stats');
	}

	static async getOnlineUsers() {
		return $api.get('/admin/users/online');
	}

	static async getRoomStats() {
		return $api.get('/admin/rooms/stats');
	}

	static async getExternalDeliveryMetrics(windowHours = 24) {
		return $api.get('/admin/operations/external-delivery', { params: { window_hours: windowHours } });
	}

	static async getRealtimeRedisMetrics() {
		return $api.get('/admin/operations/realtime-redis');
	}

	static async getPostgresPoolMetrics() {
		return $api.get('/admin/operations/postgres-pool');
	}

	static async getHttpMetrics() {
		return $api.get('/admin/operations/http');
	}
}