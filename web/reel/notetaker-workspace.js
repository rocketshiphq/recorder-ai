const teamSignOutKey = "notetaker-team-signed-out-at";

export function teamWorkspaceHash(hash) {
  if (typeof hash !== "string" || hash.length > 4096) return "";
  if (/^#meetings\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(hash)) return hash;
  if (/^#(?:meetings(?:\/reel_[a-f0-9]{64})?|calendar|tasks|connect)$/.test(hash)) return hash;
  return /^#(?:calendar-meeting|meeting-request)=(?:[A-Za-z0-9_.!~*'()-]|%[a-fA-F0-9]{2})+$/.test(hash) ? hash : "";
}

export function recordTeamSignOut() {
  try { localStorage.setItem(teamSignOutKey, String(Date.now())); } catch { /* Storage can be disabled. */ }
}

export function recentTeamSignOut() {
  try {
    const elapsed = Date.now() - Number(localStorage.getItem(teamSignOutKey));
    return elapsed >= 0 && elapsed <= 15_000;
  } catch { return false; }
}

export function clearTeamSignOut() {
  try { localStorage.removeItem(teamSignOutKey); } catch { /* Storage can be disabled. */ }
}
