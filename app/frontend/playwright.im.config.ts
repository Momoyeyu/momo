// Only a Vite document is needed. No backend, platform connection or saved game.
import {defineConfig} from '@playwright/test';

const port = Number(process.env.MOMO_IM_PREVIEW_PORT || 51387);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid preview port');
const baseURL = 'http://127.0.0.1:' + port;
process.env.MOMO_E2E_BASE_URL = baseURL;
const offline = 'http://127.0.0.1:1';
export default defineConfig({
  testDir: './e2e', testMatch: /im-.*\.spec\.ts$/, workers: 1,
  timeout: 45000, expect: {timeout:8000}, reporter: [['list']],
  use: {baseURL, trace:'off', video:'off', screenshot:'off', serviceWorkers:'block'},
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --strictPort --port ' + port,
    url: baseURL, reuseExistingServer:false,
    env: {
      MOMO_E2E_BASE_URL:baseURL, MOMO_DESKTOP_TOKEN:'', MOMO_WEB_ORIGIN:baseURL,
      MOMO_WEB_API_UPSTREAM:offline, MOMO_WEB_LLM_UPSTREAM:offline,
      MOMO_WEB_TTS_UPSTREAM:offline, MOMO_WEB_ASR_UPSTREAM:offline,
    },
  },
  projects: [{name:'chromium', use:{browserName:'chromium'}}, {name:'webkit',use:{browserName:'webkit'}}],
});
