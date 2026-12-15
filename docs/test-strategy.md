# BeaconLab test strategy

## Product risks

The highest-risk failures are privacy failures, not visual defects:

1. A viewer reads a location without an active share.
2. A coarse share leaks exact coordinates.
3. An expired or revoked share continues to work.
4. A stale device update overwrites a newer location.
5. An invalid API key can publish or share a device location.
6. CI passes while browser behavior is broken, or fails so often that engineers ignore it.

## Test layers

### Unit tests

Fast tests cover coordinate rounding, API-key hashing, timestamp validation, and share activity. These tests pin the small rules that protect privacy.

### API integration tests

Tests start the real HTTP server on an ephemeral port with an in-memory SQLite database. They verify status codes, response contracts, authorization, coarse precision, expiry, revocation, stale writes, and stable error bodies.

Time is injected into the server. Expiry tests advance the clock directly instead of sleeping, which keeps the suite fast and deterministic.

### Browser tests

Playwright tests use roles and labels rather than CSS selectors. The main flow registers a device, publishes a location, creates a coarse share, and reads the shared location. A second test covers the viewer entry and viewer validation states.

On failure, Playwright retains a trace, screenshot, and video. Jenkins archives JUnit results and the HTML report; GitHub Actions uploads Playwright diagnostics on failure.

### Load smoke test

The load script creates independent devices, publishes updates, and reads them back concurrently. It reports request count plus p50, p95, and maximum latency. It is a smoke check for obvious contention and error paths, not a capacity claim.

### Container and deployment checks

CI builds the Docker image. The Kubernetes manifest includes readiness and liveness probes, resource requests and limits, non-root execution, a read-only root filesystem, and dropped Linux capabilities.

## Flake controls

- No fixed sleeps in tests.
- Injected clocks for expiry.
- In-memory databases and ephemeral ports for isolation.
- Accessible locators in browser tests.
- Retries only in CI, with traces retained so a retry does not hide the first failure.
- Failure artifacts uploaded from GitHub Actions and archived from Jenkins.

## Test authoring guardrails

New tests are treated as untrusted until a person checks three things:

1. The test would fail if the privacy rule were removed.
2. The expected value comes from the product rule, not from copying current output.
3. The test is deterministic and does not depend on execution order.

That review step is the difference between more tests and better coverage.
