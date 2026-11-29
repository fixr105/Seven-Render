import { describe, expect, it } from 'vitest';
import { preferCreatedFileId } from '../applicationDraftId';

describe('preferCreatedFileId', () => {
  it('uses the File ID when create also returns an APP id', () => {
    expect(
      preferCreatedFileId({ loanApplicationId: 'APP-1', fileId: 'SF001' })
    ).toBe('SF001');
  });

  it('falls back to loanApplicationId when fileId is missing', () => {
    expect(preferCreatedFileId({ loanApplicationId: 'recABC' })).toBe('recABC');
  });
});
