// Shared setup for the migration tests: the pieces of a Supabase project the migrations reference
// (roles, auth.users, auth.uid(), storage tables), and a helper that applies every migration, in
// file-name order, to a fresh PGlite database (Postgres compiled to WebAssembly, in memory).
//
// PGlite is one connection, so these tests check what each statement and function does, not two
// calls racing. Nothing here connects to a real database.
import fs from 'node:fs'
import path from 'node:path'

export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../migrations')

export const SUPABASE_STUBS = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text,
    email_confirmed_at timestamptz,
    raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
    raw_app_meta_data jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now()
  );
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean,
    file_size_limit bigint, allowed_mime_types text[]);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
`

export function migrationFiles() {
  return fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()
}

/** PGlite, or null when it isn't installed (the caller then skips). */
export async function loadPGlite() {
  try {
    return (await import('@electric-sql/pglite')).PGlite
  } catch {
    return null
  }
}

/**
 * A fresh database with the Supabase stand-ins and every migration up to and including `through`
 * (a file name; default: all of them). `onFile` runs before each file, for tests that seed data
 * between migrations.
 */
export async function openDatabase(PGlite, { through = null, onFile = null } = {}) {
  const db = new PGlite()
  await db.exec(SUPABASE_STUBS)
  for (const file of migrationFiles()) {
    if (onFile) await onFile(db, file)
    try {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'))
    } catch (err) {
      throw new Error(`migration ${file} failed: ${err.message}`)
    }
    if (through && file === through) break
  }
  return db
}

export async function applyMigration(db, file) {
  await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'))
}
