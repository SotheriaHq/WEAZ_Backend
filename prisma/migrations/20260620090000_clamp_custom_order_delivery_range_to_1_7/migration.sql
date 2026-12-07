
UPDATE "CustomOrderConfiguration"
SET "deliveryMaxDays" = LEAST(GREATEST("deliveryMaxDays", 1), 7),
    "deliveryMinDays" = LEAST(GREATEST("deliveryMinDays", 1), 7)
WHERE "deliveryMaxDays" > 7
   OR "deliveryMinDays" > 7
   OR "deliveryMaxDays" < 1
   OR "deliveryMinDays" < 1;

UPDATE "CustomOrderConfiguration"
SET "deliveryMinDays" = "deliveryMaxDays"
WHERE "deliveryMinDays" > "deliveryMaxDays";

