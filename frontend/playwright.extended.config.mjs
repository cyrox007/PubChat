import { defineConfig, devices } from '@playwright/test';
import baseline from './playwright.config.mjs';

// Separate workflow; the four-project baseline and its checks stay unchanged.
export default defineConfig({
  ...baseline,
  workers: 2,
  retries: 0,
  projects: [
    { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
    { name: 'edge', use: { ...devices['Desktop Edge'], channel: 'msedge' } },
    { name: 'iphone-webkit', use: { ...devices['iPhone 13'], browserName: 'webkit' } },
  ],
  testMatch: /(?:auth-session|realtime-ticket|pwa-mobile-chat|chat-photo-attachment|realtime-heartbeat-ack|pwa-cache-recovery|messenger-policy-routing|crypto-prekey-guard|activity-ux-01|people-ux-01|call-overlay-ux-01|device-sessions-ux-01)\.spec\.mjs$/,
});
