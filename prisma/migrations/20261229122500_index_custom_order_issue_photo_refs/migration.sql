CREATE INDEX "CustomOrderIssue_photoFileIds_gin"
  ON "CustomOrderIssue" USING GIN (("evidenceJson" -> 'photoFileIds'));
