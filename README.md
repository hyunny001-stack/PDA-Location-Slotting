# PDA Location Slotting

Static PDA and admin pages call a same-origin Vercel Node 24 API. Postgres access stays on the server. The app uses `pg` with a lazy, bounded per-instance pool and the Neon **pooled** URL, because placement saves and cascading admin deletes need multi-statement transactions on one connection. Hosted connections verify TLS certificates; the runtime never creates schema. Use the Singapore (`sin1`) Vercel region with a Singapore Neon database.

## Development and verification

```sh
npm ci --include=dev
npm run check
npm test
npm run build
```

Tests start a disposable local PostgreSQL as an unprivileged OS user and use fixture data only. The build copies only the browser assets to `dist/`; `api/index.js` is the Vercel function. Use `vercel dev` in the previously verified linked project for local browser/API development with isolated credentials. API endpoints will fail closed if their credentials are missing.

## Database and Vercel setup (Preview first)

1. Select the approved isolated Neon branch and dedicated database. Confirm the project/branch and run `SELECT current_database(), session_user, current_user` on the owner connection. Pass its **direct** URL as `DATABASE_URL_UNPOOLED` in a protected local process or secret file and run `npm run db:migrate`. The transactional migration records its checksum and re-running verifies its history. Never set the owner URL in the deployed application or run the migration in the build.
2. Create a separate non-owner `slotting_runtime` login in Neon. In this dedicated database, as the owner, run:

   ```sql
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
   GRANT USAGE ON SCHEMA public TO slotting_runtime;
   GRANT SELECT, INSERT, UPDATE, DELETE ON public.item_mappings, public.placement_logs TO slotting_runtime;
   GRANT EXECUTE ON FUNCTION public.claim_next_item_mapping(text),
     public.claim_item_mapping_by_item(text,text,text), public.renew_item_mapping_claim(uuid,text),
     public.complete_item_mapping(uuid,text) TO slotting_runtime;
   ```

   Do not grant membership in the owner role or access to the migration ledger. Check the runtime login can read both tables and cannot create tables in `public` or alter either table. The bootstrap SQL is `db/migrations/0001_init.sql`; `sql/` holds historical Supabase artifacts, not Neon migrations.
3. In the linked `dio-pda-slotting` Vercel project (Framework Preset: Other), set **Preview-only** secrets `DATABASE_URL` (runtime pooled), `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET` and `PDA_INTEGRATION_TOKEN`. Use random high-entropy admin passwords and separate secrets/tokens (at least 32 characters for the signing secret and integration token). Rotate the session secret to revoke existing sessions. Configure environment-specific deployment protection/network access as appropriate for warehouse devices: PDA endpoints intentionally retain no-login operation, and the device ID coordinates leases but is not user authentication. Use Vercel edge rate limits for the admin login and public PDA API before public deployment.
4. Build Preview and test worker count, both scanner modes, admin authentication and test import/export/cleanup, and the bearer contracts in [docs/integration-api.md](docs/integration-api.md) against isolated fixture rows. Keep Production secrets and records out of Preview. Do not treat a successful build as live Neon connectivity or scanner acceptance.

## Live cutover (separate approval required)

1. Rehearse the migration and transfer on an isolated target. Check the canonical Vercel alias and old GitHub Pages bookmark shapes with query strings (including `?mode=location-first`). Confirm the two integration clients are ready to switch and that the admin has access on the new host. If using Vercel Protection, confirm that it does not obstruct the approved PDA clients and server-to-server authentication.
2. At the scheduled window, stop all Supabase writers (old scanners, admin, and both server integrations); enforce the write fence at the source, not just in the UI. Allow in-flight operations to drain and capture a protected backup of both tables before the final scan. Keep source reads available for the approved operator. Neither the transfer's count checks nor paginated REST reads replace a write fence. Compare REST counts with owner-side counts to detect restricted role visibility.
3. From a protected shell, provide `SUPABASE_URL` and `SUPABASE_ANON_KEY` with approved read access, and `DATABASE_URL` pointing to the **approved dedicated Neon target** with copy privileges. Run `node scripts/migrate-from-supabase.mjs --dry-run` (source counts only, no target connection) then `node scripts/migrate-from-supabase.mjs`. Confirm the destination and reported counts/checksums for both tables before enabling any writes. Copy preserves UUIDs, arrays, claim/status, timestamp precision, foreign keys and log idempotency keys. A conflicting or nonmatching destination aborts the whole transaction; identical replay is safe; never use the script to overwrite a running Neon store. The transfer takes a source snapshot in memory and is intended for this small database.
4. After approval, deploy Production against the restricted pooled Neon role and switch both companion clients to the integration API. Enable the Pages redirect only when the new application and integration paths are ready: merging the branch into the Pages publishing source activates it. Validate bookmark paths, admin authorization, worker count, both scanner modes and a controlled job including completion read-back. Old Pages and Vercel have different origins, so browser-local device IDs do not move across hosts: clear or wait out outstanding leases during the fenced window. Retire legacy anonymous write access; keep a read-only backup through the rollback window.

## Rollback

Before any Neon writes, fence the new writers, restore the old application links/Pages branch and companion settings, and reopen Supabase writers only after verifying that Supabase is still authoritative. After any Neon writes, first fence both stores; either roll forward or reconcile/export new Neon rows and events back to Supabase with independently verified provenance and counts. Do not just restore the old alias or resume old writers against stale data. Keep both backups, migration logs and transfer checksums.
