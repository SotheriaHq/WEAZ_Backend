SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION aru_admin_audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('aru.audit_log_maintenance', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'TRUNCATE' THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ADMIN_AUDIT_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END $$;

DROP TRIGGER IF EXISTS "AdminAuditLog_append_only_row" ON "AdminAuditLog";
CREATE TRIGGER "AdminAuditLog_append_only_row"
  BEFORE UPDATE OR DELETE ON "AdminAuditLog"
  FOR EACH ROW EXECUTE FUNCTION aru_admin_audit_log_append_only();

DROP TRIGGER IF EXISTS "AdminAuditLog_append_only_truncate" ON "AdminAuditLog";
CREATE TRIGGER "AdminAuditLog_append_only_truncate"
  BEFORE TRUNCATE ON "AdminAuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION aru_admin_audit_log_append_only();
