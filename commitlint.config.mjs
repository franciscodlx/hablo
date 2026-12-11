// Conventional Commits, in English (submission materials must be in English).
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'scope-enum': [
      1,
      'always',
      ['api', 'web', 'e2e', 'infra', 'docs', 'ci', 'deps', 'domain', 'relay', 'agent', 'muse'],
    ],
    'header-max-length': [2, 'always', 100],
  },
};
