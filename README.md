# BeaconLab

BeaconLab is a privacy-first location sharing service and test automation platform. A device owner can publish location updates and grant another person time-limited access at exact or coarse precision. Shares expire automatically and can be revoked immediately.

The project is intentionally small enough to understand end to end, while exercising the parts that matter in production web and server testing: API contracts, authorization, privacy rules, SQL persistence, browser automation, failure diagnostics, load checks, containers, Kubernetes manifests, and CI pipelines.

## What it proves

- TypeScript service design with strict types and no runtime framework dependency.
- REST API testing for authentication, authorization, validation, stale writes, expiry, and revocation.
- SQLite schema design with foreign keys, indexes, audit events, and transactional upserts.
- Playwright browser tests using accessible roles and labels, with trace, screenshot, and video capture on failure.
- Deterministic tests through injected clocks and in-memory databases.
- Load smoke checks with p50, p95, and max latency reporting.
- GitHub Actions and Jenkins pipelines for unit, API, browser, and container checks.
- Docker and Kubernetes deployment definitions with health probes, resource limits, and non-root execution.

## Architecture

```mermaid
flowchart LR
    Owner[Device owner] -->|API key| API[TypeScript HTTP service]
    Viewer[Viewer] -->|Time-limited share| API
    Browser[Web UI] --> API
    API --> Auth[Hashed API keys]
    API --> Privacy[Precision and expiry rules]
    API --> DB[(SQLite)]
    API --> Audit[Audit events]
    Tests[Unit, API, Playwright, load tests] --> API
    CI[GitHub Actions and Jenkins] --> Tests
```

## Privacy model

1. Device API keys are shown once and stored only as SHA-256 hashes.
2. Location reads require either the owner key or an active share capability token, shown once at share creation and stored only as a hash. Knowing a viewer ID alone is not enough.
3. Coarse shares round coordinates to two decimal places, roughly 1.1 km at the equator. This is a fixed grid, not a radius around the true position. Two points a few metres apart can round to grid points about 1.1 km apart when they sit either side of a rounding boundary, and the halfway value rounds toward positive infinity, so 0.005 becomes 0.01 while -0.005 becomes 0. The longitude step also shrinks with latitude, from about 1.1 km at the equator to almost nothing near the poles, where a latitude such as 89.999 rounds to 90 and longitude carries no meaning. At the antimeridian, 179.999 rounds to 180 and -179.999 rounds to -180, which are the same meridian written with opposite signs. Coarse accuracy is bucketed to whole kilometres, timestamps to the hour, and freshness to whole hours, so the metadata does not undo the rounding.
4. Shares have explicit expiry times and can be revoked. Share precedence is per viewer: the newest share for a viewer governs, and creating one supersedes (revokes) that viewer's earlier shares. Revoking or expiring the governing share leaves the viewer with no access; an older exact or coarse share never becomes effective again, so revocation cannot silently increase a viewer's precision. `GET /api/devices/:id/shares` marks the governing share per viewer with `effective: true`, so the owner can see the effective precision for each viewer before revoking anything.
5. Stale location writes are rejected so an old update cannot overwrite a newer one. The one exception: a current fix may replace a future-dated fix, so a corrected device clock is not locked out.
6. Registration, updates, reads, denied reads, share creation, and revocation are audited.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness check |
| `GET` | `/ready` | Readiness check including database access |
| `GET` | `/metrics` | Request, error, update, and read counters |
| `POST` | `/api/devices` | Register a device and receive its API key |
| `POST` | `/api/devices/:id/location` | Publish a location with `x-api-key` |
| `GET` | `/api/devices/:id/location` | Read as owner, or as viewer with `?viewerId=` plus the `x-share-token` from share creation |
| `POST` | `/api/devices/:id/shares` | Create an exact or coarse expiring share |
| `DELETE` | `/api/devices/:id/shares/:shareId` | Revoke a share |
| `GET` | `/openapi.json` | OpenAPI document |
| `PATCH` | `/api/devices/:id` | Rename a device (owner key) |
| `DELETE` | `/api/devices/:id` | Delete a device and its data (owner key) |
| `POST` | `/api/devices/:id/api-key/rotate` | Rotate the API key and revoke all shares (owner key) |
| `GET` | `/api/devices/:id/shares` | List shares (owner key) |
| `DELETE` | `/api/devices/:id/location` | Delete location and history and revoke all shares (owner key) |
| `GET` | `/api/devices/:id/location/history` | Location history (owner key) |
| `POST` | `/api/devices/:id/geofence/evaluate` | Geofence check (owner key) |
| `GET` | `/api/devices/:id/export` | Export owner data (owner key) |
| `GET` | `/api/devices/:id/audit` | Audit trail (owner key) |

Example:

```bash
curl -s -X POST http://127.0.0.1:3000/api/devices \
  -H 'content-type: application/json' \
  -d '{"ownerId":"ashutosh","name":"Travel phone"}'
```

## Run locally

Requirements: Node.js 22.13 or newer (the built-in SQLite module is unflagged from 22.13).

```bash
npm ci
npm run build
npm start
```

Open `http://127.0.0.1:3000`.

## Test

```bash
# Unit and API integration tests
npm test

# Browser tests
npx playwright install --with-deps chromium
npm run test:e2e

# Full suite
npm run test:all

# Load smoke check against a running server
BASE_URL=http://127.0.0.1:3000 npm run load:smoke
```

Configuration is through environment variables, or a local `.env` file copied from `.env.example` (loaded by `npm start`; containers take variables from their own environment). Back up the database with the SQLite backup API or copy the `-wal` and `-shm` files alongside the `.db` file, otherwise recent writes are missing from the copy:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Listen port. `0` picks a free port and logs the bound port. |
| `HOST` | all interfaces | Listen address. |
| `DB_PATH` | `./beaconlab.db` | SQLite database file. Use `:memory:` for an ephemeral database. |
| `METRICS_TOKEN` | unset | When set, `/metrics` requires it in `x-metrics-token`. When unset, `/metrics` is loopback only. |

The GPS simulator prints seed-deterministic coordinates with optional faults (`FAULT` one of `none`, `drift`, `jump`, `stale`, `inaccurate`; `SEED` any integer, `COUNT` 0 to 10000): `SEED=7 COUNT=20 FAULT=jump npm run simulate:gps`. Timestamps start at the current time, and fixes are spaced 10 seconds apart, so large counts run into the future.

Requests are rate limited to 300 per minute per IP per route (`/health` and `/ready` are exempt), and device registration is limited to 20 per minute per IP. Device and share IDs in the path are normalized before bucketing, so changing IDs does not reset a limit. Buckets expire after their one minute window and are swept on later requests; the bucket table is capped at 10000 entries, and once it is full new callers share one overflow bucket instead of evicting active buckets. Forwarded proxy headers are ignored, so behind a proxy or NAT all clients share the proxy address bucket. Limits live in process memory, which matches the single replica design; running multiple replicas would need shared storage for the limits to mean the same thing on each replica. Retention caps keep the newest 1000 history entries, 1000 genuine audit events, 100 read or denied audit events, and 100 revoked or expired shares per device; creating a share for a viewer supersedes that viewer's earlier shares. Registration, rename, location updates and reads, denied reads, share creation and revocation, key rotation, export, history and geofence reads, and deletions are audited.

The API tests inject a controllable clock, so expiry behavior is verified without sleeping or depending on wall-clock timing. Each test server uses an in-memory SQLite database and an ephemeral port.

## Containers and Kubernetes

```bash
docker build -t beaconlab:local .
docker compose up --build
# Kubernetes: build and load the image into your cluster first, for example
# kind load docker-image beaconlab:latest, or push it to a registry and
# update the image name in k8s/beaconlab.yaml.
docker build -t beaconlab:latest .
kubectl apply -f k8s/beaconlab.yaml
```

The Kubernetes manifest runs a single replica on a persistent volume claim, which matches the single-writer SQLite design. A production version should replace SQLite with a replicated database before scaling out, terminate TLS at the ingress, and manage secrets through the platform secret store.

## Test strategy

See [docs/test-strategy.md](docs/test-strategy.md) for the risk model, test layers, flake controls, and test authoring guardrails.

## Project layout

```text
src/          Service and domain rules
tests/        Unit and API integration tests
e2e/          Playwright browser tests
scripts/      Load smoke tooling and GPS simulator
k8s/          Kubernetes deployment and service
docs/         Test strategy and design notes
```

## License

MIT
