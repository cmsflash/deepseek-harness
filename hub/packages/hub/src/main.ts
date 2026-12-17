// Entry kept for deploy/docker/entrypoint.sh (`hub`): runs the secure hub from apps/server (vault, sign-in, pairing).
// Env is read there: HUB_DATA_DIR, HUB_PORT, HUB_HOST, HUB_STATIC_DIR, HUB_ORIGIN (or HUB_PUBLIC_URL), HUB_TRUST_PROXY,
// HUB_DB, HUB_BLOB_DIR. The round-3 token variables (HUB_USER_TOKEN, HUB_MACHINE_TOKENS) are no longer used.
await import('../../../apps/server/src/main.ts' as string)
