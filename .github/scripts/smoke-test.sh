#!/usr/bin/env bash
# เปิด image กับ PostgreSQL ว่างที่ localhost:5432 แล้วตรวจ API, หน้าเว็บ และ SQLite
set -euo pipefail

IMAGE="$1"
BASE="http://127.0.0.1:3004"
PASSWORD="smoke-test-only"
WORK="$(mktemp -d)"

cat > "$WORK/config" <<EOF
HOSPCODE=00000
PORT=3004
HOST=0.0.0.0
UAT_MODE=YES
SEND_SERVICE_TIME=false
SERVICE_TIME_WEB_PASSWORD=$PASSWORD
HIS_PROVIDER=HOSxPv4
HIS_DB_CLIENT=pg
HIS_DB_HOST=127.0.0.1
HIS_DB_PORT=5432
HIS_DB_NAME=postgres
HIS_DB_USER=postgres
HIS_DB_PASSWORD=smoke
NREFER_API_URL=http://127.0.0.1:9
MOPH_ERP_API_URL=http://127.0.0.1:9
ERP_API_URL=http://127.0.0.1:9
PHER_API_URL=http://127.0.0.1:9
MOPH_ERP_APIKEY=smoke
MOPH_ERP_SECRETKEY=smoke
REQUEST_KEY=smoke-request
SECRET_KEY=smoke-secret-key-smoke
EOF

docker run --rm --network host -e PGPASSWORD=smoke postgres:16-alpine \
  psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 \
  -c "CREATE TABLE opdconfig (hospitalcode varchar)" -c "INSERT INTO opdconfig VALUES ('00000')"

docker run -d --name smoke --network host -v "$WORK/config:/usr/src/his_connect/config:ro" "$IMAGE"
trap 'code=$?; [ $code -eq 0 ] || docker logs smoke; docker rm -f smoke >/dev/null; rm -rf "$WORK"; exit $code' EXIT

for _ in $(seq 1 30); do
  curl -fsS -o /dev/null "$BASE" 2>/dev/null && break
  sleep 2
done

echo "healthcheck command inside the container"
docker exec smoke curl -fsS -o /dev/null http://localhost:3004

echo "service time page"
curl -fsS "$BASE/service-time/" | grep -q 'app.js'
curl -fsS -o /dev/null "$BASE/service-time/app.js"

echo "login and SQLite history"
TOKEN="$(curl -fsS -H 'content-type: application/json' -d "{\"password\":\"$PASSWORD\"}" "$BASE/service-time/api/login" | jq -er .token)"
curl -fsS -H "authorization: Bearer $TOKEN" "$BASE/service-time/api/days?from=2026-01-01&to=2026-01-02" | jq -e '.historyAvailable == true'
echo "smoke test passed"
