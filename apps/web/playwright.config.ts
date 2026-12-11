import { defineConfig } from '@playwright/test'
import { viteUrl } from './e2e/stack-ports.ts'

const oneAtATimeFiles = [
  ...['sso.spec.ts', 'team.spec.ts', 'sessions.spec.ts', 'workspaces.spec.ts'].map((file) => `01-access/${file}`),
  '08-admin/spyria-version.spec.ts',
]

export default defineConfig({
  fullyParallel: true,
  workers: Number(process.env.WORKERS ?? 3),
  globalSetup: './e2e/global-setup.ts',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: [
    ['list'],
    ['./e2e/platform-gate.ts'],
    [
      'json',
      {
        outputFile: new URL('../../.check/e2e-results.json', import.meta.url).pathname,
      },
    ],
    ...(process.env.CI ? [['github'] as const] : []),
  ],
  use: { baseURL: viteUrl, timezoneId: 'UTC', screenshot: 'only-on-failure' },
  projects: [
    { name: 'platform', testDir: 'e2e/00-platform' },
    {
      name: 'one-at-a-time',
      testDir: 'e2e',
      testMatch: oneAtATimeFiles,
      fullyParallel: false,
      workers: 1,
      dependencies: ['platform'],
    },
    {
      name: 'e2e',
      testDir: 'e2e',
      testIgnore: ['00-platform/**', '09-phone/**', ...oneAtATimeFiles],
      dependencies: ['platform'],
    },
    {
      name: 'phone',
      testDir: 'e2e/09-phone',
      use: { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true },
      dependencies: ['platform'],
    },
  ],
})
