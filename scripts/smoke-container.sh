#!/bin/sh
# Run from the source checkout after docker build -t keeco:review -f deploy/Dockerfile .
set -eu
image=${1:?Pass the local KeeCo image tag}
name=keeco-review-$(node -p "require('node:crypto').randomBytes(8).toString('hex')")
network=$name-net
postgres=$name-db
api=$name-api

cleanup() {
  docker rm -fv "$api" "$postgres" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# All data and credentials are disposable. No host ports or shared volumes.
# The isolated database is empty and has no concurrent writers.
docker network create --internal "$network" >/dev/null
docker run -d --name "$postgres" --network "$network" --network-alias postgres \
  --tmpfs /var/lib/postgresql/data:rw,size=512m \
  -e POSTGRES_DB=keeco -e POSTGRES_USER=keeco -e POSTGRES_PASSWORD=keeco_dev_only \
  postgres:17-alpine@sha256:526f86d93c6ea08fd3f1fe5605650cacc781b2c6013169a0ad8f42c7d3d84f32 postgres -c transaction_timeout=60s >/dev/null

attempt=0
until docker exec "$postgres" pg_isready -h 127.0.0.1 -U keeco -d keeco >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    docker logs --tail 30 "$postgres" >&2
    exit 1
  fi
  sleep 1
done

docker run --rm --network "$network" "$image" \
  node apps/cli/dist/index.js db migrate --allow-runtime-identity-rename --config deploy/container.yaml >/dev/null
docker run -d --name "$api" --network "$network" --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges --init \
  -e SMOKE_COOKIE="$name" "$image" sh -ec '
    cp deploy/container.yaml /tmp/review.yaml
    printf "\\nidentity:\\n  cookieName: %s\\nartifacts:\\n  directory: /tmp/attachments\\nconsolePlugins: { builtin: true }\\n" "$SMOKE_COOKIE" >> /tmp/review.yaml
    exec node apps/api/dist/index.js --config /tmp/review.yaml' >/dev/null

if ! docker exec -i "$api" node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { managementPlugins } from './apps/api/dist/management-plugins.js';
import { loadConfig } from '@keeco/config';

const { consolePlugins } = await loadConfig('/tmp/review.yaml');
assert.equal(consolePlugins.builtin, true);
const plugins = managementPlugins(undefined, consolePlugins);
const releases = await plugins.releases.list();
assert.deepEqual(releases.map(r => r.key), ['platform-console', 'tenant-console']);
for (const plugin of await plugins.consoles()) {
  assert.equal(plugin.installer, undefined);
  assert.equal((await plugin.authorize([], '')).active.size, 0);
  const grant = plugin.catalog.installationScope === 'deployment'
    ? { tenantId: '' } : { tenantId: 'tenant', kind: 'organization' };
  const { active } = await plugin.authorize([grant], '');
  assert.equal(active.get(grant)?.digest, plugin.catalog.digest);
  assert.ok(active.get(grant)?.installationId);
}

const receipt = JSON.parse(readFileSync('release-manifest.json', 'utf8'));
assert.match(receipt.release, /^keeco-[a-f0-9]{12}$/);
assert.ok(receipt.artifacts?.length > 0);
for (const { file, sha256 } of receipt.artifacts) {
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), sha256, file);
}
const base = 'http://127.0.0.1:4310';
const deadline = Date.now() + 90000;
let readyBody;
while (true) {
  const response = await fetch(base + '/health/ready', { signal: AbortSignal.timeout(3000) }).catch(() => null);
  if (response?.ok) {
    readyBody = await response.json();
    break;
  }
  assert.ok(Date.now() < deadline, 'API readiness timed out');
  await setTimeout(500);
}
assert.equal(readyBody?.ready, true);
assert.equal(readyBody?.release, receipt.release);
assert.equal((await fetch(base + '/health/live')).status, 200);
const auth = await fetch(base + '/api/public/v1/auth-mode');
assert.equal(auth.status, 200);
assert.equal((await auth.json()).mode, 'managed');
const app = await fetch(base + '/');
assert.equal(app.status, 200);
assert.match(app.headers.get('content-type'), /text\/html/);
assert.match(await app.text(), /<html/i);
console.log(`${receipt.release}: verified ${receipt.artifacts.length} artifacts, readiness, liveness, managed auth mode and web HTML`);
NODE
then
  docker logs --tail 40 "$api" >&2
  exit 1
fi
