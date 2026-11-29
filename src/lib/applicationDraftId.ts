/** The form route resolves a File ID (`SF…`) or an Airtable record id, not an `APP-…` id. */
export function preferCreatedFileId(
  data?: { fileId?: string | null; loanApplicationId?: string | null } | null
): string | null {
  const fileId = String(data?.fileId || '').trim();
  if (fileId) return fileId;
  const loanApplicationId = String(data?.loanApplicationId || '').trim();
  return loanApplicationId || null;
}
