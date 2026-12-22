const transform = { '^.+\\.ts$': ['@swc/jest', { jsc: { parser: { syntax: 'typescript', decorators: true }, transform: { legacyDecorator: true, decoratorMetadata: true }, target: 'es2022', keepClassNames: true }, module: { type: 'commonjs', ignoreDynamic: true } }] };
const base = { testEnvironment: 'node', transform, moduleFileExtensions: ['ts', 'js', 'mjs', 'json', 'node'] };
/** Integration files each create their own organizations, so they can share one test database and run in parallel. */
module.exports = {
  testTimeout: 60000,
  maxWorkers: 3,
  projects: [
    { ...base, displayName: 'unit', testMatch: ['<rootDir>/src/**/*.spec.ts', '<rootDir>/test/unit/**/*.spec.ts'] },
    { ...base, displayName: 'integration', testMatch: ['<rootDir>/test/integration/**/*.spec.ts'], globalSetup: '<rootDir>/test/global-setup.js', setupFiles: ['<rootDir>/test/env.js'] },
  ],
};
