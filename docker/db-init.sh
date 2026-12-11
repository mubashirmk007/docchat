#!/bin/sh
# Runs once, on first start of the Postgres volume, as the superuser.
# The app connects as a separate role that is NOT a superuser and has NO BYPASSRLS,
# so row level security applies to every query the app makes.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE docchat_app LOGIN PASSWORD '${APP_DB_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE DATABASE docchat OWNER docchat_app;
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname docchat <<SQL
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
SQL
