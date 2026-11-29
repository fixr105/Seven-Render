import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import { AuthService, authService } from '../auth.service.js';
import { n8nClient } from '../../services/airtable/n8nClient.js';

jest.mock('../../utils/logger.js', () => ({
  defaultLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../services/airtable/n8nClient.js', () => ({
  n8nClient: {
    getUserAccounts: jest.fn(),
    fetchTable: jest.fn(),
  },
}));

const mockN8n = n8nClient as unknown as {
  getUserAccounts: jest.Mock;
  fetchTable: jest.Mock;
};

describe('login clientId from account client_ID', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    AuthService.clearUserAccountsCache();
  });

  it('uses the account client_ID when the Clients table does not contain the row', async () => {
    const password = await bcrypt.hash('client-id-fixture', 4);
    mockN8n.getUserAccounts.mockResolvedValue([
      {
        id: 'recUser',
        Username: 'dealer@example.com',
        Password: password,
        Role: 'client',
        'Account Status': 'Active',
        client_ID: 'USER-backfilled',
      },
    ] as never);
    mockN8n.fetchTable.mockResolvedValue([] as never);

    const user = await authService.validateCredentials('dealer@example.com', 'client-id-fixture');

    expect(user?.clientId).toBe('USER-backfilled');
  });
});
