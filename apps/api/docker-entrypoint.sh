#!/bin/sh
set -e

export PATH="/app/node_modules/.bin:$PATH"

echo "Menjalankan Prisma migrate deploy..."
./node_modules/.bin/prisma migrate deploy

echo "Menjalankan seed (aman dijalankan ulang, memakai upsert)..."
./node_modules/.bin/prisma db seed || true

echo "Starting API..."
exec node dist/main.js
