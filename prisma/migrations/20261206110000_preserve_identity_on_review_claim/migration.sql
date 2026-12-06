CREATE OR REPLACE FUNCTION aru_invalidate_brand_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    UPDATE "BrandIdentityCheck" SET state='SUPERSEDED',reason='APPLICATION_REPLACED'
      WHERE "brandId"=NEW."brandId" AND "applicationId"<>NEW."_id" AND state<>'SUPERSEDED';
  ELSIF (to_jsonb(NEW) - ARRAY['status','updatedAt','reviewStartedAt','reviewedAt','reviewedById','infoRequestMessage','infoRequestedItems','rejectionReasons'])
    IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','updatedAt','reviewStartedAt','reviewedAt','reviewedById','infoRequestMessage','infoRequestedItems','rejectionReasons']) THEN
    UPDATE "BrandIdentityCheck" SET state='SUPERSEDED',reason='APPLICATION_CHANGED'
      WHERE "applicationId"=NEW."_id" AND state<>'SUPERSEDED';
  END IF;
  RETURN NEW;
END $$;
