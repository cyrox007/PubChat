// UI lifecycle only. Server-side authorization remains authoritative.
export function createModerationCaseScope() {
  let generation = 0;
  let key = null;
  let claimed = false;
  return {
    select(nextKey, nextClaimed) {
      if (key !== nextKey || claimed !== nextClaimed) {
        key = nextKey;
        claimed = nextClaimed;
        generation++;
        return true;
      }
      return false;
    },
    invalidate() { generation++; },
    capture(requireClaim = true) {
      return key && (!requireClaim || claimed) ? { key, generation, requireClaim } : null;
    },
    accepts(token) {
      return Boolean(token && token.key === key && token.generation === generation && (!token.requireClaim || claimed));
    },
  };
}
