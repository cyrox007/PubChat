import $api from '@/API';

export default class MediaQuotaService {
  static ownQuota(signal) {
    return $api.get('/media/v1/quota', { signal });
  }
}
