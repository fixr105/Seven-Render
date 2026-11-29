import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Request, Response } from 'express';
import { CreditController } from '../credit.controller.js';
import { KAMController } from '../kam.controller.js';
import { LoanController } from '../loan.controller.js';
import { n8nClient } from '../../services/airtable/n8nClient.js';

jest.mock('../../services/airtable/n8nClient.js', () => ({
  n8nClient: {
    fetchTable: jest.fn(async () => []),
  },
}));

jest.mock('../../utils/logger.js', () => ({
  defaultLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../utils/adminLogger.js', () => ({
  logAdminActivity: jest.fn(),
  logClientAction: jest.fn(),
  AdminActionType: {},
}));

jest.mock('../../services/rbac/rbacFilter.service.js', () => ({
  invalidateRbacRequestCache: jest.fn(),
  rbacFilterService: {
    getKAMManagedClientIds: jest.fn(async () => []),
    filterLoanApplications: jest.fn(async (rows: unknown[]) => rows),
    filterCommissionLedger: jest.fn(async (rows: unknown[]) => rows),
    filterFileAuditLog: jest.fn(async (rows: unknown[]) => rows),
  },
}));

const fetchTable = n8nClient.fetchTable as unknown as jest.MockedFunction<
  (...args: unknown[]) => Promise<unknown[]>
>;

function response(): Response {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response;
}

describe('dashboard and list loan fetches', () => {
  beforeEach(() => {
    fetchTable.mockClear();
    fetchTable.mockResolvedValue([]);
  });

  it('gives the credit dashboard and loan list 20 seconds', async () => {
    const credit = new CreditController();
    const req = { query: {}, user: { role: 'credit_team' } } as unknown as Request;

    await credit.getDashboard(req, response());
    await credit.listApplications(req, response());

    expect(fetchTable).toHaveBeenCalledWith('Loan Application', true, undefined, 20_000);
    expect(fetchTable).toHaveBeenCalledWith('File Auditing Log', true, undefined, 20_000);
  });

  it('loads the credit dashboard when the audit log times out', async () => {
    fetchTable.mockImplementation(async (table: unknown) => {
      if (table === 'File Auditing Log') {
        throw Object.assign(new Error('Upstream slow, retry'), { name: 'UpstreamTimeoutError' });
      }
      return [];
    });
    const credit = new CreditController();
    const res = response() as Response & { body?: { success?: boolean } };
    await credit.getDashboard({ query: {} } as unknown as Request, res);
    expect(res.body?.success).toBe(true);
  });

  it('gives the KAM dashboard and loan list 20 seconds', async () => {
    const kam = new KAMController();
    const req = {
      query: {},
      user: { role: 'kam', kamId: 'KAM001', email: 'kam@example.com' },
    } as unknown as Request;

    await kam.getDashboard(req, response());
    await kam.listApplications(req, response());

    const loanCalls = fetchTable.mock.calls.filter((call) => call[0] === 'Loan Application');
    expect(loanCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of loanCalls) {
      expect(call[3]).toBe(20_000);
    }
  });

  it('opens a loan file when the audit log times out', async () => {
    fetchTable.mockImplementation(async (table: unknown) => {
      if (table === 'File Auditing Log') {
        throw Object.assign(new Error('Upstream slow, retry'), { name: 'UpstreamTimeoutError' });
      }
      if (table === 'Loan Application') {
        return [{ id: 'rec1', 'File ID': 'SF1', Client: 'USER-1', Status: 'draft' }];
      }
      return [];
    });
    const loans = new LoanController();
    const res = response() as Response & { body?: { success?: boolean; data?: { fileId?: string } } };
    await loans.getApplication(
      {
        params: { id: 'SF1' },
        user: { role: 'client', clientId: 'USER-1', email: 'dealer@example.com', id: 'rec-user' },
      } as unknown as Request,
      res
    );
    expect(res.body?.success).toBe(true);
    expect(res.body?.data?.fileId).toBe('SF1');
  });
});
