// dotenv/config is a Node-only side effect (reads .env via node:fs); the
// Workers config comes from the ALERTS_CONFIG KV binding. Aliased to this
// empty module by scripts/build-hono.mjs.
export {};
