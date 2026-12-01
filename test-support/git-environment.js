import { devNull } from 'node:os';

// Git and CLI subprocesses inherit these settings from the test worker.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'SkillSync Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'SkillSync Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});
