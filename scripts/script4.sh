#!/usr/bin/env bash

#set -Eeuo pipefail


cd "/home/mc/repos/envai-kamuilan/scripts"
###############################################################################
# Load environment variables
###############################################################################
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "$SCRIPT_DIR/.env" ]]; then
    echo "ERROR: .env file not found."
    exit 1
fi

set -a
source "$SCRIPT_DIR/.env"
set +a

: "${LLAMAINDEX_BASE_URL:?Missing LLAMAINDEX_BASE_URL}"
: "${LLAMAINDEX_API_KEY:?Missing LLAMAINDEX_API_KEY}"
: "${GOOGLE_API_URL:?Missing GOOGLE_API_URL}"
: "${GOOGLE_MODEL:?Missing GOOGLE_MODEL}"
: "${GEMINI_API_KEY:?Missing GEMINI_API_KEY}"
: "${MONGO_CONTAINER:?Missing MONGO_CONTAINER}"
: "${MONGO_DB:?Missing MONGO_DB}"

###############################################################################
# Go to project directory
###############################################################################
cd /home/mc/docker-files/kpss_alim

last=$(printf '%s\n' *.html | sort | tail -n1)

mkdir -p "data/${last%.html}"


sudo docker exec -i "$MONGO_CONTAINER" mongosh --eval \
'db.getSiblingDB("'"$MONGO_DB"'").jobs.renameCollection("jobs_backup031")'

sudo docker exec -i "$MONGO_CONTAINER" mongosh "$MONGO_DB" --quiet --eval \
'db.jobs_backup031.updateMany({}, {$set:{is_active:false}})'

###############################################################################
# Download only new PDFs
###############################################################################
awk '/ContentColumn/ {found=1} found' "$last" |
grep "<a href='ilanDetay.aspx?kod=[^']*'" -o |
grep "'.*'" -o |
sed "s|^'|'https://kamuilan.sbb.gov.tr/|g" |
xargs -n1 -I{} bash -c '

file_name=$(curl --fail -Is --proxy socks5h://127.0.0.1:1080 \
    -H "Referer: https://kamuilan.sbb.gov.tr/arsiv.aspx" "{}" |
    grep -i "Content-Disposition" |
    sed -n "s/.*filename=\(.*\)$/\1/p")

echo "$file_name"

escaped_file_name=$(
printf "%s" "$file_name" |
tr -d "\r\n" |
sed "s/[\"\\]/\\&/g"
)

row_count=$(
sudo docker exec -i "'"$MONGO_CONTAINER"'" \
mongosh "'"$MONGO_DB"'" \
--quiet \
--eval "db.jobs_backup031.countDocuments({file_name:\"$escaped_file_name\"})"
)

if [[ "$row_count" -gt 0 ]]; then

    echo "Already processed ($row_count record(s))."

    sudo docker exec -i "'"$MONGO_CONTAINER"'" \
    mongosh "'"$MONGO_DB"'" \
    --quiet \
    --eval "
        db.jobs_backup031.updateMany({
            file_name: \"$escaped_file_name\"
        }, {\$set:{is_active:true}});
    "

else

    echo "New PDF."

    file_part=$(echo "{}" | sed "s|/|_|g")
    file_out="data/'"${last%.html}"'/${file_part}.pdf"

    echo "$file_out"

    curl --fail --proxy socks5h://127.0.0.1:1080 \
        -H "Referer: https://kamuilan.sbb.gov.tr/arsiv.aspx" \
        "{}" \
        -o "$file_out"

    sleep "'"$DOWNLOAD_DELAY"'"

fi
'

###############################################################################
# Restore every backed-up job, preserving each job's active state
###############################################################################
sudo docker exec -i "$MONGO_CONTAINER" mongosh "$MONGO_DB" --quiet --eval \
'db.jobs_backup031.find().forEach(function(doc){db.jobs.insertOne(doc);})'

cd /home/mc/repos/envai-kamuilan

MONGODB_URI=mongodb://localhost:27017/ilanlar_db \
  npm run indexing:notify -- --since 24h  --dry-run
  
  
MONGODB_URI=mongodb://localhost:27017/ilanlar_db \
  npm run indexing:notify -- --since 24h