import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AddDealerModal } from '../AddDealerModal';
import { apiService } from '../../../services/api';

const authMock = vi.hoisted(() => ({
  user: {
    id: 'USER-kam',
    email: 'kam@test.local',
    role: 'kam' as const,
    name: 'Test KAM' as string | null,
    kamId: undefined as string | undefined,
    associatedProfile: undefined as string | undefined,
  },
}));

vi.mock('../../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: authMock.user,
    loading: false,
  }),
}));

vi.mock('../../../services/api', () => ({
  apiService: {
    createDealer: vi.fn(),
    listLoanProducts: vi.fn().mockResolvedValue({
      success: true,
      data: [{ id: 'recP', productId: 'LP012', productName: 'B2C EV', active: true }],
    }),
  },
}));

async function fillAccount(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByRole('textbox', { name: 'Client Name' }), 'Qa Motors');
  await user.type(screen.getByRole('textbox', { name: 'Login Email' }), 'a@b.co');
  await user.type(screen.getByLabelText('Password'), 'Secret123');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
}

async function fillBusiness(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByRole('textbox', { name: 'Dealer Contact' }), '9043963606');
  await user.type(screen.getByRole('textbox', { name: 'Dealer PAN' }), 'GUFPS3547K');
  await user.click(screen.getByRole('button', { name: 'Next' }));
}

async function fillAddress(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByRole('textbox', { name: 'Dealer Address' }), '134 Lenin Nagar');
  await user.type(screen.getByRole('textbox', { name: 'Dealer City' }), 'Puducherry');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Dealer State' }), 'Puducherry');
  await user.type(screen.getByRole('textbox', { name: 'Dealer Pincode' }), '605008');
  await user.click(screen.getByRole('button', { name: 'Next' }));
}

describe('AddDealerModal', () => {
  beforeEach(() => {
    vi.mocked(apiService.createDealer).mockReset();
    authMock.user = {
      id: 'USER-kam',
      email: 'kam@test.local',
      role: 'kam',
      name: 'Test KAM',
      kamId: undefined,
      associatedProfile: undefined,
    };
    window.history.replaceState({}, '', '/');
  });

  it('shows the KAM name and keeps the form body scrollable', () => {
    render(<AddDealerModal isOpen onClose={() => {}} />);

    expect(screen.getByRole('textbox', { name: 'Assigned KAM' })).toHaveValue('Test KAM');
    expect(screen.getByRole('textbox', { name: 'Assigned KAM' })).not.toHaveValue('USER-kam');

    const dialog = screen.getByRole('dialog', { name: 'Add dealer' });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.className).toContain('h-dvh');
    expect(dialog.className).toContain('w-dvw');
    expect(dialog.querySelector('.overflow-y-auto')).toBeTruthy();
  });

  it('shows Associated Profile when the session name is a raw user id', () => {
    authMock.user = {
      id: 'recKAM',
      email: 'kam@test.local',
      role: 'kam',
      name: 'USER-1767430965768-xkughnmb6',
      kamId: 'USER-1767430965768-xkughnmb6',
      associatedProfile: 'Sagar',
    };
    render(<AddDealerModal isOpen onClose={() => {}} />);

    expect(screen.getByRole('textbox', { name: 'Assigned KAM' })).toHaveValue(
      'Sagar (USER-1767430965768-xkughnmb6)'
    );
  });

  it('names each field that blocks Next', async () => {
    const user = userEvent.setup();
    render(<AddDealerModal isOpen onClose={() => {}} />);

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Products' })).not.toHaveValue(''));
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeEnabled();
    await user.click(next);

    expect(screen.getByRole('alert', { name: 'Fields to fix' })).toHaveTextContent('Client Name: Client name must be at least 2 characters');
    expect(screen.getByRole('alert', { name: 'Fields to fix' })).toHaveTextContent('Login Email: A valid email is required');
    expect(screen.getByRole('alert', { name: 'Fields to fix' })).toHaveTextContent('Password: Password must be 8 to 72 characters and include a letter and a digit');
    expect(screen.queryByRole('textbox', { name: 'Trade Name' })).not.toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: 'Client Name' }), 'Jo');
    await user.type(screen.getByRole('textbox', { name: 'Login Email' }), 'a@b.co');
    await user.type(screen.getByLabelText('Password'), 'Secret123');
    await user.click(next);
    expect(screen.getByRole('textbox', { name: 'Trade Name' })).toBeInTheDocument();
  });

  it('drops the two-character error on both names once the client name is long enough', async () => {
    const user = userEvent.setup();
    render(<AddDealerModal isOpen onClose={() => {}} />);

    const client = screen.getByRole('textbox', { name: 'Client Name' });
    await user.type(client, 'A');
    await user.tab();

    expect(screen.getByText('Client name must be at least 2 characters')).toBeInTheDocument();
    expect(screen.getByText('Primary contact name must be at least 2 characters')).toBeInTheDocument();

    await user.type(client, 'cme');

    expect(screen.queryByText('Client name must be at least 2 characters')).not.toBeInTheDocument();
    expect(screen.queryByText('Primary contact name must be at least 2 characters')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Primary Contact Name' })).toHaveValue('Acme');
  });

  it('shows the GST mismatch that keeps Next disabled on the business step', async () => {
    const user = userEvent.setup();
    render(<AddDealerModal isOpen onClose={() => {}} />);
    await fillAccount(user);
    await user.click(screen.getByRole('button', { name: 'Next' }));

    await user.type(screen.getByRole('textbox', { name: 'Dealer Contact' }), '9043963606');
    await user.type(screen.getByRole('textbox', { name: 'Dealer PAN' }), 'GUFPS3547K');
    await user.type(screen.getByRole('textbox', { name: 'GST Number' }), '29AAAAA0000A1Z5');

    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('alert', { name: 'Fields to fix' })).toHaveTextContent('GST Number: GST number does not match the dealer PAN');
    expect(screen.queryByRole('textbox', { name: 'Dealer Address' })).not.toBeInTheDocument();
  });

  it('accepts a mobile number typed with a leading zero on the business step', async () => {
    const user = userEvent.setup();
    render(<AddDealerModal isOpen onClose={() => {}} />);
    await fillAccount(user);
    await user.click(screen.getByRole('button', { name: 'Next' }));

    await user.type(screen.getByRole('textbox', { name: 'Dealer Contact' }), '09876543210');
    await user.type(screen.getByRole('textbox', { name: 'Dealer PAN' }), 'GUFPS3547K');

    expect(screen.getByRole('textbox', { name: 'Dealer Contact' })).toHaveValue('9876543210');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('copies the client name until that field is edited', async () => {
    const user = userEvent.setup();
    render(<AddDealerModal isOpen onClose={() => {}} />);

    await user.type(screen.getByRole('textbox', { name: 'Client Name' }), 'Qa Motors');
    expect(screen.getByRole('textbox', { name: 'Primary Contact Name' })).toHaveValue('Qa Motors');

    await user.clear(screen.getByRole('textbox', { name: 'Primary Contact Name' }));
    await user.type(screen.getByRole('textbox', { name: 'Primary Contact Name' }), 'Desk');
    await user.type(screen.getByRole('textbox', { name: 'Client Name' }), ' Two');
    expect(screen.getByRole('textbox', { name: 'Primary Contact Name' })).toHaveValue('Desk');
  });

  it('requires the account number confirmation to match', async () => {
    const user = userEvent.setup();
    render(<AddDealerModal isOpen onClose={() => {}} />);
    await fillAccount(user);
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await fillBusiness(user);
    await fillAddress(user);

    await user.type(screen.getByLabelText('Dealer Bank Name'), 'State Bank');
    await user.type(screen.getByLabelText('Dealer Account Number'), '44392819978');
    await user.type(screen.getByLabelText('Confirm Account Number'), '44392819979');
    await user.type(screen.getByLabelText('Dealer IFSC'), 'SBIN0000900');
    await user.click(screen.getByRole('button', { name: 'Create dealer' }));
    expect(screen.getByRole('alert', { name: 'Fields to fix' })).toHaveTextContent('Confirm Account Number: Account numbers must match');

    await user.clear(screen.getByLabelText('Confirm Account Number'));
    await user.type(screen.getByLabelText('Confirm Account Number'), '44392819978');
    expect(screen.queryByRole('alert', { name: 'Fields to fix' })).not.toBeInTheDocument();
  });

  it('shows Try again after a failed step and resends the resume', async () => {
    const user = userEvent.setup();
    const resume = { clientId: 'USER-1', clientRecordId: 'recCLIENT1', kycRecordId: '' };
    vi.mocked(apiService.createDealer)
      .mockResolvedValueOnce({
        success: false,
        error_type: 'STEP_FAILED',
        step: 'B',
        error: 'airtable down',
        resume,
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          clientId: 'USER-1',
          clientRecordId: 'recCLIENT1',
          kycRecordId: 'recKYC1',
          kycRecord: 'KYC1',
          dealerId: 'DLR1',
          email: 'a@b.co',
          name: 'QA MOTORS',
          role: 'client',
        },
      });

    render(<AddDealerModal isOpen onClose={() => {}} />);
    await fillAccount(user);
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await fillBusiness(user);
    await fillAddress(user);
    await user.type(screen.getByLabelText('Dealer Bank Name'), 'State Bank');
    await user.type(screen.getByLabelText('Dealer Account Number'), '44392819978');
    await user.type(screen.getByLabelText('Confirm Account Number'), '44392819978');
    await user.type(screen.getByLabelText('Dealer IFSC'), 'SBIN0000900');
    await user.click(screen.getByRole('button', { name: 'Create dealer' }));

    expect(await screen.findByText(/Could not finish creating the dealer \(step B\)/)).toBeInTheDocument();
    expect(screen.getByText('airtable down')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(apiService.createDealer).toHaveBeenCalledTimes(2));
    const firstPayload = vi.mocked(apiService.createDealer).mock.calls[0][0] as Record<string, unknown>;
    expect(firstPayload).not.toHaveProperty('Assigned KAM');
    expect(firstPayload).not.toHaveProperty('assignedKAM');
    expect(JSON.stringify(firstPayload)).not.toContain('Test KAM');
    expect(vi.mocked(apiService.createDealer).mock.calls[1][0]).toEqual(
      expect.objectContaining({ resume })
    );
  });

  it('keeps the password out of storage and the URL', async () => {
    const user = userEvent.setup();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    render(<AddDealerModal isOpen onClose={() => {}} />);
    await user.type(screen.getByLabelText('Password'), 'Secret123');
    expect(window.location.href).not.toContain('Secret123');
    const stored = setItem.mock.calls.map((call) => `${call[0]}=${call[1]}`).join('\n');
    expect(stored).not.toContain('Secret123');
    setItem.mockRestore();
  });
});
