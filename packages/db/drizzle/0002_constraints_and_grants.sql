-- Two of our own bookings on the same calendar can never overlap (pending or confirmed).
ALTER TABLE appointments
  ADD CONSTRAINT appointments_no_overlap
  EXCLUDE USING gist (calendar_key WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
  WHERE (status IN ('pending', 'confirmed'));
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_time_order CHECK (ends_at > starts_at);
--> statement-breakpoint
-- Least privilege for app_user on tables Better Auth manages through app_system.
REVOKE ALL ON sessions, accounts, verifications FROM app_user;
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON users, memberships, invitations FROM app_user;
--> statement-breakpoint
REVOKE INSERT, DELETE ON organizations FROM app_user;
--> statement-breakpoint
-- The audit log is append-only for the app.
REVOKE UPDATE, DELETE ON audit_log FROM app_user;
