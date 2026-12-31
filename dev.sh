#!/usr/bin/env bash
# Bring up local dev dependencies (Postgres dev + test, Redis).
set -euo pipefail
cd "$(dirname "$0")"

docker compose up -d

SERVICES=(rentals-postgres-dev rentals-postgres-test rentals-redis-dev)
TIMEOUT=60

health() {
  # Missing container reports "missing" rather than failing under `set -e`.
  docker inspect -f '{{.State.Health.Status}}' "$1" 2>/dev/null || echo missing
}

echo "Waiting for services to be healthy (timeout ${TIMEOUT}s)..."
deadline=$(( SECONDS + TIMEOUT ))

while true; do
  unhealthy=()
  for svc in "${SERVICES[@]}"; do
    [ "$(health "$svc")" = "healthy" ] || unhealthy+=("$svc")
  done

  [ ${#unhealthy[@]} -eq 0 ] && break

  # A container that never goes healthy — a port clash, a corrupt volume —
  # would otherwise hang this script forever with no explanation.
  if [ $SECONDS -ge $deadline ]; then
    echo
    echo "Timed out after ${TIMEOUT}s. These are not healthy:" >&2
    for svc in "${unhealthy[@]}"; do
      echo "  - $svc: $(health "$svc")" >&2
      docker logs --tail 20 "$svc" 2>&1 | sed "s/^/      /" >&2
    done
    exit 1
  fi

  sleep 1
done

# The two unprivileged roles the API connects as. Roles belong to the server,
# not to a database, but the grants inside are per database, so it runs on both.
# Changes nothing when they already exist.
docker exec -i rentals-postgres-dev psql -q -v ON_ERROR_STOP=1 -U rentals -d rentals_dev < db/roles.sql
docker exec -i rentals-postgres-test psql -q -v ON_ERROR_STOP=1 -U rentals -d rentals_test < db/roles.sql

echo "Dev services ready:"
echo "  Postgres (dev):  postgresql://rentals:rentals@localhost:5434/rentals_dev"
echo "  Postgres (test): postgresql://rentals:rentals@localhost:5433/rentals_test"
echo "  Redis:           redis://localhost:6380"
