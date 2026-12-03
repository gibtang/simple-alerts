import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// No R2 incremental cache: every dashboard route is force-dynamic and reads
// live D1 state; static assets are served from the worker's assets bundle.
export default defineCloudflareConfig({});
