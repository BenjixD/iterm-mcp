// jest.config.cjs
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
      },
    ],
  },
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  testMatch: ['**/test/unit/**/*.test.ts'],
  // Eval checkouts live under evals/workspace; their copies of the tests aren't ours.
  testPathIgnorePatterns: ['/node_modules/', '/evals/workspace/'],
  modulePathIgnorePatterns: ['<rootDir>/evals/workspace/'],
  // Coverage collection
  collectCoverage: false,
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/index.ts',
  ],
  // Display options
  verbose: true,
};