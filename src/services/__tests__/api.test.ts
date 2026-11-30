import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiService } from '../api';

describe('apiService request logical success handling', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('returns a dealer step failure without retrying the create', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        success: false,
        error_type: 'STEP_FAILED',
        step: 'B',
        error: 'Field "KYC Verified" cannot accept the provided value',
        resume: { clientId: 'USER-1', clientRecordId: 'recCLIENT', kycRecordId: '' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await apiService.createDealer({
      clientName: 'ACME',
      primaryContactName: 'ACME',
      email: 'acme@example.com',
      password: 'Secret123',
      enabledModules: ['M1'],
      products: 'LP012',
      commissionRate: 0,
      status: 'Active',
      kyc: {
        tradeName: 'ACME',
        dealerName: 'ACME',
        dealerContact: '9000000001',
        gstNumber: '',
        dealerPan: 'ABCDE1234F',
        kycVerified: true,
        kycVerifiedDate: '2026-11-18',
        notes: '',
        address: 'Probe address',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001',
        bankName: 'State Bank of India',
        accountNumber: '123456789012',
        ifsc: 'SBIN0000001',
        nameInBank: 'ACME',
        selectedDealerDisplay: 'ACME',
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error_type).toBe('STEP_FAILED');
    expect(result.step).toBe('B');
    expect(result.error).toContain('KYC Verified');
  });

  it('maps HTTP 200 with success:false body to failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: false, error: 'n8n rejected write' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await apiService.createApplication({
      productId: 'LP001',
      applicantName: 'Test User',
      requestedLoanAmount: 100000,
      formData: {},
      saveAsDraft: false,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('n8n rejected write');
  });

  it('sends validateOnly when validating an application submission', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true, data: { warnings: ['warn'] } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.validateApplicationSubmission({
      productId: 'LP001',
      applicantName: 'Test User',
      requestedLoanAmount: 100000,
      formData: { field1: 'value' },
      clientSubmissionId: 'submit-123',
    });

    const [, requestInit] = fetchMock.mock.calls[0];
    expect(requestInit.method).toBe('POST');
    expect(JSON.parse(requestInit.body)).toMatchObject({
      validateOnly: true,
      clientSubmissionId: 'submit-123',
    });
  });

  it('sends clientSubmissionId for draft submit requests', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.submitApplication('app-123', { clientSubmissionId: 'submit-456' });

    const [url, requestInit] = fetchMock.mock.calls[0];
    expect(url).toContain('/loan-applications/app-123/submit');
    expect(requestInit.method).toBe('POST');
    expect(JSON.parse(requestInit.body)).toEqual({ clientSubmissionId: 'submit-456' });
  });

  it('uses same-origin /api when VITE_API_BASE_URL points at retired Fly host', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://seven-render.fly.dev');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true, data: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.getClientVehicles('LP015');

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/client/vehicles?productId=LP015');
  });

  it('builds full API URL when VITE_API_BASE_URL is a non-Fly host', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.example.com');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true, data: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.getClientVehicles('LP015');

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.com/api/client/vehicles?productId=LP015');
  });

  it('preserves auth token when backend returns CLIENT_NOT_LINKED', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              user: {
                id: 'user-1',
                email: 'client@example.com',
                role: 'client',
                clientId: 'CL001',
              },
              token: 'test-token',
            },
          }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            success: false,
            error: 'Client account not linked.',
            code: 'CLIENT_NOT_LINKED',
          }),
      });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.login('client@example.com', 'password');
    expect(sessionStorage.getItem('seven_auth_token')).toBe('test-token');

    const result = await apiService.getFormConfig('LP012');

    expect(result.success).toBe(false);
    expect(result.code).toBe('CLIENT_NOT_LINKED');
    expect(sessionStorage.getItem('seven_auth_token')).toBe('test-token');
  });

  it('clears auth token when backend returns LOGIN_REQUIRED', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              user: {
                id: 'user-1',
                email: 'client@example.com',
                role: 'client',
                clientId: 'CL001',
              },
              token: 'test-token',
            },
          }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            success: false,
            error: 'Session expired. Please login again.',
            code: 'LOGIN_REQUIRED',
          }),
      });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.login('client@example.com', 'password');
    await apiService.getMe();

    expect(sessionStorage.getItem('seven_auth_token')).toBeNull();
  });

  it('does not clear auth token on a bare 401', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              user: {
                id: 'user-1',
                email: 'client@example.com',
                role: 'client',
                clientId: 'CL001',
              },
              token: 'test-token',
            },
          }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            success: false,
            error: 'Not allowed',
          }),
      });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.login('client@example.com', 'password');
    const result = await apiService.getMe();

    expect(result.success).toBe(false);
    expect(sessionStorage.getItem('seven_auth_token')).toBe('test-token');
  });

  it('posts closeApplication to credit close endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.closeApplication('app-123', 'Archive notes');

    const [url, requestInit] = fetchMock.mock.calls[0];
    expect(url).toContain('/credit/loan-applications/app-123/close');
    expect(requestInit.method).toBe('POST');
    expect(JSON.parse(requestInit.body)).toEqual({ notes: 'Archive notes' });
  });

  it('posts credit ledger dispute flag', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiService.flagCreditLedgerDispute('ledger-1', 'Incorrect amount');

    const [url, requestInit] = fetchMock.mock.calls[0];
    expect(url).toContain('/credit/ledger/ledger-1/flag-dispute');
    expect(JSON.parse(requestInit.body)).toEqual({ reason: 'Incorrect amount' });
  });

  it('keeps waiting past 30 seconds while the generated DO file is saved', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () =>
              JSON.stringify({
                success: true,
                data: { url: 'https://files.example/stored-do.pdf', fileName: 'DO.pdf' },
              }),
          });
        }, 31_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = apiService.storeGeneratedDoPdf({
      url: 'https://pdf-temp-files.s3.us-west-2.amazonaws.com/job/DO.pdf',
      fileName: 'DO.pdf',
    });
    await vi.advanceTimersByTimeAsync(31_000);
    const result = await pending;

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    vi.useRealTimers();
  });
});
