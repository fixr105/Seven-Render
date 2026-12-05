import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const auth = vi.hoisted(() => ({ user: { role: 'client', clientId: 'CL-1' } as { role: string; clientId: string | null } }));
vi.mock('../../../auth/AuthContext', () => ({ useAuth: () => ({ user: auth.user }) }));
const api = vi.hoisted(() => ({ fintreeGet: vi.fn(), fintreePost: vi.fn() }));
vi.mock('../../../services/api', () => ({ apiService: api }));

import { LenderVisibilityModal } from '../LenderVisibilityModal';

const notVisible = { success: true, data: { visibility: { applicable: true, visible_to_all: false, lenders: [{ name: 'Fintree', status: null, visible: false, reason: 'not_registered' }], kam_contacted_at: null } } };

describe('LenderVisibilityModal', () => {
  beforeEach(() => { api.fintreeGet.mockReset(); api.fintreePost.mockReset(); sessionStorage.clear(); auth.user = { role: 'client', clientId: 'CL-1' }; });

  it('shows once per session for a dealer not visible to all lenders; Contact KAM raises the query', async () => {
    api.fintreeGet.mockResolvedValue(notVisible);
    api.fintreePost.mockResolvedValue({ success: true, data: { contact: { sent: true, kam_contacted_at: new Date().toISOString(), already_sent: false } } });
    render(<LenderVisibilityModal />);
    await screen.findByText('You are not visible to all lenders');
    expect(screen.getByText('Not yet registered with this lender')).toBeTruthy();
    fireEvent.click(screen.getByTestId('lender-visibility-contact-kam'));
    await screen.findByTestId('lender-visibility-sent');
    expect(api.fintreePost).toHaveBeenCalledWith('/dealer/contact-kam', {});
    // second mount in the same session → no second check
    render(<LenderVisibilityModal />);
    expect(api.fintreeGet).toHaveBeenCalledTimes(1);
  });

  it('renders nothing when Fintree is not armed (applicable:false) or dealer is visible', async () => {
    api.fintreeGet.mockResolvedValue({ success: true, data: { visibility: { applicable: false, visible_to_all: true, lenders: [], kam_contacted_at: null } } });
    const { container } = render(<LenderVisibilityModal />);
    await waitFor(() => expect(api.fintreeGet).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
    expect(screen.queryByText('You are not visible to all lenders')).toBeNull();
  });

  it('never runs for KAM / credit / admin', async () => {
    auth.user = { role: 'kam', clientId: null };
    render(<LenderVisibilityModal />);
    expect(api.fintreeGet).not.toHaveBeenCalled();
  });

  it('already contacted in the last 24h → shows "sent", no button', async () => {
    api.fintreeGet.mockResolvedValue({ success: true, data: { visibility: { ...notVisible.data.visibility, kam_contacted_at: new Date().toISOString() } } });
    render(<LenderVisibilityModal />);
    await screen.findByTestId('lender-visibility-sent');
    expect(screen.queryByTestId('lender-visibility-contact-kam')).toBeNull();
  });
});
