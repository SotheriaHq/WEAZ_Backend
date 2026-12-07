export const designSizingFields = () => ({
  sizingMode: 'CUSTOM' as const,
  rtwSizes: [] as string[],
  rtwSizeSystem: null,
  rtwSizeType: null,
  customOrderEnabled: true,
});

export const DRAFT_REASON_UPLOAD_INCOMPLETE = 'UPLOAD_INCOMPLETE';

export const clearUploadIncomplete = (draftReason: string | null) =>
  draftReason === DRAFT_REASON_UPLOAD_INCOMPLETE ? { draftReason: null } : {};
