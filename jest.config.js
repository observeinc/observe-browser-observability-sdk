module.exports = {
  testEnvironment: 'jsdom',
  testEnvironmentOptions: {
    // This gives window.location a real value (pathname '/test.html').
    // Tests cannot reassign window.location, because jsdom rejects it as navigation.
    url: 'http://localhost/test.html',
  },
  testMatch: ['**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/', '/tests/functional/'],
  setupFilesAfterEnv: ['<rootDir>/tests/non-functional/setup.js'],
  testTimeout: 10000,
  verbose: true,
  transform: {},
  transformIgnorePatterns: [
    'node_modules/(?!(@opentelemetry)/)',
  ],
  // Coverage runs only with the --coverage flag.
  collectCoverageFrom: [
    'src/**/*.js',
    '!src/**/*.d.ts',
    '!**/node_modules/**',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'text-summary'],
  coveragePathIgnorePatterns: [
    '/node_modules/',
    '/tests/',
    '/dist/',
  ],
};
