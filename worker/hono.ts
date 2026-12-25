// Must run before the app graph (react-dom/server.browser) initializes.
import './messagechannel-polyfill';
import { createHonoApp } from './app';
import { setWorkersEnv } from '../src/server/runtime';

// Hono Worker entry replacing the OpenNext worker for the Simple Alerts
// dashboard. Deploys via the root wrangler.jsonc (worker name `simple-alerts`,
// D1 binding DB + KV binding ALERTS_CONFIG, assets bundle). Route modules are
// the Next app's own route modules; see worker/app.ts and worker/document.tsx.

export default {
  async fetch(request: Request, env: Parameters<typeof setWorkersEnv>[0]): Promise<Response> {
    // Per-isolate bindings: config and the D1 connection cache off the same
    // globals the OpenNext worker used (src/server/config.ts, src/server/db.ts).
    setWorkersEnv(env);
    try {
      return await createHonoApp().fetch(request, env);
    } catch (error) {
      console.error('[simple-alerts] unhandled worker error', error);
      return new Response('Internal Server Error', { status: 500 });
    }
  },
};
