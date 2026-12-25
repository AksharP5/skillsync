const BLOCKED_PATH = 'SKILLSYNC_BLOCKED_PATH';

// A path SkillSync must leave alone because it holds something the vault does not.
export function blockedPathError(message) {
  return Object.assign(new Error(message), { code: BLOCKED_PATH });
}

// Returns a handler that records blocked paths when skipping them and throws otherwise.
export function blockedPathHandler(skip, blockedPaths) {
  return (error) => {
    if (!skip || error.code !== BLOCKED_PATH) throw error;
    blockedPaths.push(error.message);
  };
}
