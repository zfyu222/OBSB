#!/bin/sh
# Optional, isolated pilot. Run after preview.sh start, once per empty user.
set -eu
umask 077
cd "$(dirname "$0")"
PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
export PATH
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export DOCKER_HOST=unix:///var/run/docker.sock
project=$(sed -n 's/^project=//p' preview.sh)
case "$project" in obsb-nas-????????????) ;; *) exit 1 ;; esac
label=org.obsb.pilot
manager=$project-server
db=$project-couch
network=$project-sync
volume=$project-data
account=${1:?OBSB username required}
couch=couchdb:3.5.2.1@sha256:199ff89f9a930df6032a216570ae0169fcc36c449bb02b40fafeb6efecdb606f
cli=obsidiansb/livesync-cli:1.0.30
[ "$(docker inspect -f '{{index .Config.Labels "org.obsb.pilot"}}' "$manager")" = "$project" ]
[ "$(docker volume inspect -f '{{index .Labels "org.obsb.pilot"}}' "$volume")" = "$project" ]
root=$(docker volume inspect -f '{{.Mountpoint}}' "$volume")
case "$root" in /*/"$volume"/_data) ;; *) exit 1 ;; esac
# Classic Docker loses RepoDigests across save/load. Accept only the pinned
# linux/amd64 image configuration from this build's offline archive.
if ! docker image inspect "$couch" >/dev/null 2>&1; then
  couch=$project:couch
  [ "$(docker image inspect -f '{{.Id}}' "$couch")" = sha256:f1dc96c1aa5fb3bce81e88ea68bea50e27c01709a6296e3574579ef24263c18f ] || exit 1
fi
docker image inspect "$cli" >/dev/null
if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create --internal --label "$label=$project" "$network" >/dev/null
fi
[ "$(docker network inspect -f '{{index .Labels "org.obsb.pilot"}} {{.Internal}}' "$network")" = "$project true" ]
mkdir -p sync-state
state=$PWD/sync-state
if ! docker inspect "$db" >/dev/null 2>&1; then
  if [ ! -f "$state/admin.env" ]; then
    [ ! -d "$state/couch" ] || exit 1
    python3 -c 'import secrets;print("COUCHDB_USER=admin\nCOUCHDB_PASSWORD="+secrets.token_hex(32))' > "$state/admin.env"
  fi
  mkdir -p "$state/couch"
  chown 5984:5984 "$state/couch"
  docker run -d --name "$db" --label "$label=$project" --network "$network" --network-alias sync-couch \
    --user 5984:5984 --env-file "$state/admin.env" --log-driver none \
    -v "$state/couch:/opt/couchdb/data" -v "$PWD/sync.ini:/opt/couchdb/etc/local.d/obsb.ini:ro" \
    --restart unless-stopped "$couch" >/dev/null
fi
[ "$(docker inspect -f '{{index .Config.Labels "org.obsb.pilot"}}' "$db")" = "$project" ]
addr=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$db")
echo "$addr" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'
n=0
until [ "$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "http://$addr:5984/")" = 401 ]; do
  n=$((n+1))
  [ "$n" -lt 40 ] || { echo 'Private CouchDB unavailable' >&2; exit 1; }
  sleep 1
done
if [ "$account" = --database ]; then echo 'Private CouchDB ready'; exit 0; fi
docker exec "$manager" node -e 'process.exit(process.env.OBSB_SYNC_HOST===process.argv[1]?0:1)' "$addr"
id=$(sed -n 's/^COUCHDB_PASSWORD=//p' "$state/admin.env" | docker exec -i "$manager" node server/provision-sync.mjs "$account")
echo "$id" | grep -Eq '^[a-f0-9-]{36}$'
worker=$project-sync-$id
if ! docker inspect "$worker" >/dev/null 2>&1; then
  mkdir -p "$state/$id"
  chown 1026:100 "$state/$id"
  docker run -d --name "$worker" --label "$label=$project" --network "$network" --user 1026:100 \
    --read-only --cap-drop ALL --security-opt no-new-privileges --log-driver none --restart unless-stopped \
    --tmpfs /tmp:size=64m,mode=1777 -v "$state/$id:/data" -v "$root/vaults/$id:/vault" \
    -v "$root/server/livesync/$id.json:/run/livesync.json:ro" "$cli" --settings /run/livesync.json --vault /vault daemon >/dev/null
fi
sleep 2
[ "$(docker inspect -f '{{index .Config.Labels "org.obsb.pilot"}} {{.State.Running}} {{.RestartCount}}' "$worker")" = "$project true 0" ]
echo 'LiveSync worker started'
