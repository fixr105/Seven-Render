import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { ActionBar } from '../ActionBar';

const base = { onBack: vi.fn(), onSave: vi.fn(), onPrimary: vi.fn(), primaryLabel: 'Next' };

describe('ActionBar save highlight', () => {
  it('pulses Save draft and explains why when asked', () => {
    render(<ActionBar {...base} saveHighlight saveHint="Save a draft to switch on Video KYC" />);
    expect(screen.getByTestId('save-draft-pulse')).toBeTruthy();
    expect(screen.getByTestId('save-draft-hint').textContent).toMatch(/Video KYC/);
  });
  it('no pulse by default or when saving is disabled', () => {
    const { rerender } = render(<ActionBar {...base} />);
    expect(screen.queryByTestId('save-draft-pulse')).toBeNull();
    rerender(<ActionBar {...base} saveHighlight saveHint="x" saveDisabled />);
    expect(screen.queryByTestId('save-draft-pulse')).toBeNull();
  });
});
