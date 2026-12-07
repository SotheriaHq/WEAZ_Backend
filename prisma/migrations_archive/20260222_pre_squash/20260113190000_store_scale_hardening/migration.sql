CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "Product_name_trgm_idx" ON "Product" USING GIN ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Product_description_trgm_idx" ON "Product" USING GIN ("description" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "Product_tags_gin_idx" ON "Product" USING GIN ("tags");
CREATE INDEX IF NOT EXISTS "Product_sizes_gin_idx" ON "Product" USING GIN ("sizes");
CREATE INDEX IF NOT EXISTS "Product_colors_gin_idx" ON "Product" USING GIN ("colors");
