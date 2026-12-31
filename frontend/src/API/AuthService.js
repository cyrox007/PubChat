import $api from ".";
import { captureSessionMutationContext } from "@/API/session";

export default class AuthService {
	static async registration(data) {
		return $api.post('/identity/v2/register', data);
	}

	static async registrationPolicy(signal) {
		return $api.get('/service/version', { signal });
	}

	static async handleAvailability(handle, signal) {
		return $api.get('/identity/v2/handle-availability', { params: { handle }, signal });
	}

	static async login(data) {
		return $api.post('/identity/v2/login', data);
	}

	static async refresh() {
		return $api.post('/identity/v2/refresh');
	}

	static async logout() {
		return $api.post('/identity/v2/logout');
	}

	static async me() {
		return $api.get('/identity/v2/me');
	}

	static async sessions() {
		return $api.get('/identity/v2/sessions');
	}

	static async revokeSession(sessionUid) {
		return $api.delete(`/identity/v2/sessions/${sessionUid}`, { sessionMutationContext: captureSessionMutationContext() });
	}

	static async revokeDevice(deviceUid) {
		return $api.delete(`/identity/v2/devices/${deviceUid}`, { sessionMutationContext: captureSessionMutationContext() });
	}

	static async revokeOtherSessions() {
		return $api.post('/identity/v2/sessions/revoke-others', undefined, { sessionMutationContext: captureSessionMutationContext() });
	}

	static async getProfile(accountUid) {
		return $api.get(`/identity/v2/profiles/${accountUid}`);
	}

	static async personas() {
		return $api.get('/identity/v2/personas');
	}

	static async createPersona(data) {
		return $api.post('/identity/v2/personas', data);
	}

	static async activatePersona(personaUid) {
		return $api.post(`/identity/v2/personas/${personaUid}/activate`);
	}

	static async updatePersona(data) {
		return $api.patch('/identity/v2/persona', data);
	}

	static async updatePrivacy(data) {
		return $api.patch('/identity/v2/privacy', data);
	}

	// Legacy availability checks remain temporarily while old users/profile APIs
	// are migrated. New registration handles conflicts atomically server-side.
	static async checkUsername(username) {
		return $api.post('/users/check-username', { username });
	}

	static async checkEmail(email) {
		return $api.post('/users/check-email', { email });
	}

	static async getValidAccessToken() {
		return $api.get('/service/check-token');
	}
}
