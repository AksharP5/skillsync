import { assignPluginProfile, savePluginProfile } from '../src/core/plugins.js';

export async function seedSharedPluginProfile(vaultPath, deviceIds, { agent, ...profileOptions }) {
  const profile = await savePluginProfile({ ...profileOptions, vaultPath, name: 'shared', agent });
  const assignments = [];
  for (const deviceId of deviceIds) {
    assignments.push(await assignPluginProfile({ vaultPath, deviceId, profile: profile.name, agent }));
  }
  return { profile, assignments };
}
