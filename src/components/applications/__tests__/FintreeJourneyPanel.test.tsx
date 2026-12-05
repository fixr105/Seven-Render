import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import type { FintreeJourney } from '../../../lib/fintree/types';

vi.mock('../../../auth/AuthContext', () => ({ useAuth: () => ({ user: { role: 'client', clientId: 'CL-1' } }) }));

const api = vi.hoisted(() => ({
  fintreeJourney: vi.fn(), fintreeConsent: vi.fn(), fintreeOtpSend: vi.fn(), fintreeOtpVerify: vi.fn(), fintreeLoanCreate: vi.fn(),
  fintreeLoanStatus: vi.fn(), fintreeAadhaarResend: vi.fn(), fintreeDealer: vi.fn(), fintreeLoanDetails: vi.fn(), fintreeApplicantAdd: vi.fn(),
  fintreeApplicantAadhaar: vi.fn(), fintreeSubmit: vi.fn(), fintreeOverrideDecision: vi.fn(),
}));
vi.mock('../../../lib/fintree/api', () => ({ ...api, FintreeApiError: class extends Error { constructor(m: string, public code: string) { super(m); } } }));

import { FintreeJourneyPanel } from '../FintreeJourneyPanel';

const base = (over: Partial<FintreeJourney>): FintreeJourney => ({
  enabled: true, decision: 'pending', decision_override: null, file_id: 'F1', lan: null, route: 'not_started', next_step: null,
  status: null, stage: null, aadhaar_status: null, kyc_url: null, bureau_status: null, bureau_score: null, can_continue: null, booking: null,
  amounts: { asset_amount: null, loan_amount: null, processing_fee: null, gps_charges: null, interest_rate: null, loan_tenure: null },
  poll_again: false, last_error_code: null, last_user_message: null, submitted_at: null, last_polled: null, ops_note: null, applicants: [], ...over,
});

const fd = {
  'borrower.customerName': 'Asha Rao', 'borrower.gender': 'Female', 'borrower.dob': '1990-05-17', 'borrower.fatherName': 'Ravi', 'borrower.mobile': '9876543210', 'borrower.pan': 'ABCDE1234F',
  'borrower.address.line1': '12 MG Rd', 'borrower.address.village': 'Pune', 'borrower.address.district': 'Pune', 'borrower.address.state': 'MH', 'borrower.address.pincode': '411001',
  'loan.processingFeePct': '7', 'loan.gpsCharges': '2100', 'loan.disbursalAmount': '137400',
};

describe('FintreeJourneyPanel', () => {
  beforeEach(() => { Object.values(api).forEach((f) => f.mockReset()); });

  it('consent → borrower OTP → loan-create locks the amount and shows the LAN', async () => {
    api.fintreeJourney.mockResolvedValue(base({}));
    api.fintreeConsent.mockResolvedValue({ version: 'v1', text: 'I authorise Fintree…' });
    api.fintreeOtpSend.mockResolvedValue({ resend_after_seconds: 60 });
    api.fintreeOtpVerify.mockResolvedValue(base({}));
    api.fintreeLoanCreate.mockResolvedValue(base({ lan: 'SFL11000', route: 'aadhaar_pending', next_step: 'BORROWER_AADHAAR', kyc_url: 'https://kyc/1', amounts: { asset_amount: 150000, loan_amount: 162890, processing_fee: 10500, gps_charges: 1500, interest_rate: null, loan_tenure: null } }));
    const onJourney = vi.fn(); const onApproved = vi.fn(); const onRejected = vi.fn();

    render(<FintreeJourneyPanel fileId="F1" clientId="CL-1" productId="B2C_EV" formData={fd} offer={{ amount: 150000, pf: 10500, roi: 30, tenure: 24 }} defaultTenureMonths={24} onJourney={onJourney} onApproved={onApproved} onRejected={onRejected} />);

    await screen.findByTestId('fintree-consent');
    expect(screen.getByText(/7% incl\. GST/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('fintree-consent'));
    fireEvent.click(await screen.findByText(/Send OTP to borrower/));
    await waitFor(() => expect(api.fintreeOtpSend).toHaveBeenCalledWith(expect.objectContaining({ file_id: 'F1', client_id: 'CL-1' }), 'BORROWER', '9876543210', 'Asha Rao', 'ABCDE1234F'));
    fireEvent.change(await screen.findByPlaceholderText('Enter OTP'), { target: { value: '1234' } });
    fireEvent.click(screen.getByText(/Verify & continue/));
    await waitFor(() => expect(api.fintreeLoanCreate).toHaveBeenCalled());
    // the PF% the dealer saw is what locks; asset = gross − PF − GPS (= frozen disbursal), GPS from the file
    expect(api.fintreeLoanCreate.mock.calls[0][2]).toBe(137400);
    expect(api.fintreeLoanCreate.mock.calls[0][3]).toBe(7);
    expect(api.fintreeLoanCreate.mock.calls[0][4]).toBe(2100);
    await screen.findByText('SFL11000');
    expect(screen.getByText(/Waiting for the borrower to complete Aadhaar/)).toBeTruthy();
    expect(onJourney).toHaveBeenCalled();
    expect(onApproved).not.toHaveBeenCalled();
  });

  it('refuses to start when borrower details are incomplete (no paid call)', async () => {
    api.fintreeJourney.mockResolvedValue(base({}));
    api.fintreeConsent.mockResolvedValue({ version: 'v1', text: 'x' });
    render(<FintreeJourneyPanel fileId="F1" clientId="CL-1" productId="B2C_EV" formData={{ 'borrower.customerName': 'Asha' }} offer={{ amount: 1, pf: 0, roi: 30, tenure: 24 }} defaultTenureMonths={null} onJourney={vi.fn()} onApproved={vi.fn()} onRejected={vi.fn()} />);
    await screen.findByText(/Borrower details incomplete/);
    expect(screen.queryByText(/Send OTP/)).toBeNull();
    expect(api.fintreeOtpSend).not.toHaveBeenCalled();
  });

  it('bureau rejected → onRejected with the lender message, nothing else clickable', async () => {
    const onRejected = vi.fn();
    api.fintreeJourney.mockResolvedValue(base({ lan: 'SFL1', route: 'bureau_rejected', next_step: 'BUREAU_REJECTED', last_user_message: 'Bureau did not meet lender criteria.' }));
    render(<FintreeJourneyPanel fileId="F1" clientId="CL-1" productId="B2C_EV" formData={fd} offer={{ amount: 1, pf: 0, roi: 30, tenure: 24 }} defaultTenureMonths={null} onJourney={vi.fn()} onApproved={vi.fn()} onRejected={onRejected} />);
    await waitFor(() => expect(onRejected).toHaveBeenCalledWith(expect.objectContaining({ route: 'bureau_rejected' }), 'Bureau did not meet lender criteria.'));
  });

  it('approval detected → onApproved exactly once', async () => {
    const onApproved = vi.fn();
    api.fintreeJourney.mockResolvedValue(base({ lan: 'SFL1', route: 'check_final', decision: 'approved', submitted_at: '2026-12-05T00:00:00Z' }));
    render(<FintreeJourneyPanel fileId="F1" clientId="CL-1" productId="B2C_EV" formData={fd} offer={{ amount: 1, pf: 0, roi: 30, tenure: 24 }} defaultTenureMonths={null} onJourney={vi.fn()} onApproved={onApproved} onRejected={vi.fn()} />);
    await waitFor(() => expect(onApproved).toHaveBeenCalledTimes(1));
  });

  it('loan-details: dealer not APPROVED blocks save; single product auto-selected', async () => {
    api.fintreeJourney.mockResolvedValue(base({ lan: 'SFL1', route: 'loan_details', bureau_status: 'BUREAU APPROVED', bureau_score: 741 }));
    api.fintreeDealer.mockResolvedValue({ dealer_id: 'SFDLR1', status: 'ACTIVE', usable: false, products: [{ id: 7, e_rickshaw_model: 'M1' }] });
    render(<FintreeJourneyPanel fileId="F1" clientId="CL-1" productId="B2C_EV" formData={{ ...fd, 'enach.accountHolderName': 'Asha', 'enach.bankName': 'HDFC', 'enach.accountNumber': '1', 'enach.ifscCode': 'HDFC0001234' }} offer={{ amount: 1, pf: 0, roi: 30, tenure: 24 }} defaultTenureMonths={null} onJourney={vi.fn()} onApproved={vi.fn()} onRejected={vi.fn()} />);
    await screen.findByText(/not yet APPROVED/);
    expect((screen.getByText('Save loan details') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByDisplayValue('M1') as HTMLInputElement)).toBeTruthy();
  });
});
