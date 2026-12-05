/**
 * API Service - Frontend API Client
 * Wraps all backend endpoints, handles JWT auth, and provides role-based access
 */

import { defaultLogger } from '../utils/logger.js';
import { errorTracker } from '../utils/errorTracker.js';
import type { CibilRateBand } from '../lib/loanCalculator';

// API is same-origin on Vercel (`/api` serverless). Ignore legacy Fly hosts.
function getApiBaseUrl(): string {
  const baseUrl = (import.meta.env.VITE_API_BASE_URL || '').trim();

  // Retired Fly backend — never call it from the SPA.
  if (!baseUrl || /fly\.dev/i.test(baseUrl)) {
    return '/api';
  }

  // Ensure /api is appended if not present
  if (!baseUrl.endsWith('/api')) {
    return baseUrl.endsWith('/') ? `${baseUrl}api` : `${baseUrl}/api`;
  }
  return baseUrl;
}

const AUTH_TOKEN_STORAGE_KEY = 'seven_auth_token';

// Types
export type UserRole = 'client' | 'kam' | 'credit_team' | 'nbfc' | 'admin';

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  error_type?: string;
  errors?: Array<{ field: string; message: string }>;
  step?: string;
  resume?: { clientId: string; clientRecordId: string; kycRecordId: string };
}

export interface ClientLinkPoolItem {
  link: string;
  status?: string;
}

export interface ClientKycDealerProfile {
  id: string;
  clientId: string;
  loginEmail: string;
  status: string;
  kycVerified: boolean;
  kycVerifiedDate: string | null;
  dealerId: string;
  tradeName: string;
  dealerName: string;
  dealerContact: string;
  dealerEmail: string;
  gstNumber: string;
  dealerPan: string;
  dealerAddress: string;
  dealerCity: string;
  dealerState: string;
  dealerPincode: string;
  dealerBankName: string;
  dealerAccountNumber: string;
  dealerIfscCode: string;
  nameInBank: string;
  displayLabel: string;
  formDataPatch?: Record<string, unknown>;
}

export interface PrioritizedNBFCAssignment {
  nbfcId: string;
  priority: number;
}

export interface UserContext {
  id: string;
  email: string;
  role: UserRole;
  clientId?: string | null;
  kamId?: string | null;
  nbfcId?: string | null;
  creditTeamId?: string | null;
  name?: string;
  /** Display name from User Accounts → Associated Profile. */
  associatedProfile?: string | null;
  /** User preferences (notifications, preferences, security) from User Accounts.Settings */
  settings?: Record<string, unknown>;
}

export interface DashboardSummary {
  activeApplications: Array<{
    id: string;
    fileId: string;
    status: string;
    applicantName?: string;
    requestedAmount?: string;
  }>;
  ledgerSummary?: {
    totalEarned: number;
    pending: number;
    paid: number;
    balance: number;
  };
  pendingQueries?: Array<{
    id: string;
    fileId: string;
    applicationId?: string;
    message: string;
    raisedBy?: string;
    timestamp?: string;
  }>;
  /** KAM dashboard: queries raised to KAM (from Credit or Client) */
  pendingQuestionsFromCredit?: Array<{
    id: string;
    fileId: string;
    applicationId?: string;
    message: string;
  }>;
  ledgerDisputes?: Array<{
    id: string;
    client: string;
    amount: number;
    status: string;
  }>;
  pendingVkyc?: Array<{
    id: string;
    fileId: string;
    borrowerName: string;
    mobile: string;
    status: string;
    requestedAt: string;
    link: string;
    ageHours: number;
  }>;
  pendingB2cActions?: Array<{
    applicationId: string;
    fileId: string;
    applicantName?: string;
    type: 'compliance' | 'do';
    itemId?: 'vkyc' | 'loanAgreement' | 'enach';
    label: string;
    requestedAt: string;
    queryId?: string;
  }>;
  payoutRequests?: Array<{
    id: string;
    amount: number;
    status: string;
    requestedDate: string;
  }>;
  /** KAM dashboard: clients with performance metrics (single source for client stats) */
  clients?: Array<{
    id: string;
    name: string;
    email: string;
    activeApplications: number;
    totalFiles: number;
    filesLast30Days: number;
    pendingReview: number;
    awaitingResponse: number;
    forwarded: number;
    approved: number;
    rejected: number;
    approvalRate: number | null;
  }>;
  /** KAM dashboard: aggregate summary for top tiles */
  summary?: {
    totalClients: number;
    totalFiles: number;
    filesLast30Days: number;
    pendingReview: number;
    awaitingResponse: number;
    forwarded: number;
    approved: number;
    rejected: number;
    approvalRate: number | null;
  };
}

/**
 * Loan application as returned by list/detail APIs. Backend/Airtable may return
 * status or Status; frontend normalizes at read using app.status ?? app.Status (e.g. in useApplications).
 */
export interface LoanApplication {
  id: string;
  fileId: string;
  client: string | LoanApplicationClient;
  applicantName: string;
  loanProduct: string;
  requestedLoanAmount: string;
  documents: string | Array<{ fileName?: string; url?: string; fieldId?: string }>;
  status: string;
  assignedCreditAnalyst?: string;
  assignedNBFC?: string;
  lenderDecisionStatus?: string;
  lenderDecisionDate?: string;
  lenderDecisionRemarks?: string;
  remarks?: string;
  approvedLoanAmount?: string;
  aiFileSummary?: string;
  formData?: Record<string, unknown>;
  creationDate: string;
  submittedDate?: string;
  lastUpdated: string;
  /** API snake_case aliases (backend returns snake_case) */
  file_number?: string;
  applicant_name?: string;
  loan_product?: string | { name?: string; code?: string };
  requested_loan_amount?: number;
  approved_loan_amount?: number;
  created_at?: string;
  updated_at?: string;
  assignedKAMName?: string;
  assigned_nbfc_id?: string;
  assigned_nbfc?: { name?: string };
  assigned_credit_analyst?: string;
  lender_decision_status?: string;
  lender_decision_date?: string;
  lender_decision_remarks?: string;
  disbursedAmount?: string;
  Status?: string;
  /** Allowed next statuses for current user (from state machine); used to filter status dropdown */
  allowedNextStatuses?: string[];
}

/** Extended client type for application detail (object shape) */
export interface LoanApplicationClient {
  company_name?: string;
}

export interface FormConfig {
  categories: Array<{
    id: string;
    categoryId: string;
    categoryName: string;
    description?: string;
    displayOrder: string;
    active: string;
  }>;
  fields: Array<{
    id: string;
    fieldId: string;
    category: string;
    fieldLabel: string;
    fieldType: string;
    fieldPlaceholder?: string;
    fieldOptions?: string;
    isMandatory: string;
    displayOrder: string;
    active: string;
  }>;
  mappings: Array<{
    id: string;
    mappingId: string;
    client: string;
    category: string;
    isRequired: string;
    displayOrder: string;
  }>;
}

export interface CommissionLedgerEntry {
  id: string;
  ledgerEntryId: string;
  client: string;
  loanFile: string;
  date: string;
  disbursedAmount: string;
  commissionRate: string;
  payoutAmount: string;
  description: string;
  disputeStatus: string;
  payoutRequest: string;
}

/** Response shape for GET /clients/me/ledger */
export interface ClientLedgerResponse {
  entries: CommissionLedgerEntry[];
  currentBalance: number;
  totalEarnings: number;
  totalFeesDue: number;
}

/** Response shape for GET /kam/ledger */
export interface KAMLedgerResponse {
  entries: CommissionLedgerEntry[];
  currentBalance: number;
  clientId: string;
  totalEarnings: number;
  totalFeesDue: number;
}

/** Response shape for GET /credit/ledger */
export interface CreditLedgerResponse {
  entries: CommissionLedgerEntry[];
  stats: {
    totalPayable: number;
    totalPaid: number;
    totalEntries: number;
  };
}

export interface PayoutRequest {
  id: string;
  amount: number;
  status: string;
  requestedDate: string;
  approvedDate?: string;
  rejectedDate?: string;
  rejectionReason?: string;
}

export interface FormCategory {
  id: string;
  categoryId: string;
  categoryName: string;
  description?: string;
  displayOrder: string;
  active: string;
}

export interface CreditTeamUser {
  id: string;
  creditUserId: string;
  name: string;
  email: string;
  phone: string;
  role: string;
  status: string;
}

export interface AuditLogEntry {
  id: string;
  logEntryId: string;
  file: string;
  timestamp: string;
  actor: string;
  actionEventType: string;
  detailsMessage: string;
  targetUserRole: string;
  resolved: string;
}

const ENTITLEMENT_ERROR_CODES = new Set([
  'CLIENT_NOT_LINKED',
  'NO_PRODUCTS_ASSIGNED',
  'PRODUCT_NOT_ASSIGNED',
  'PRODUCT_ID_REQUIRED',
  'AUTH_REQUIRED',
]);

function shouldClearAuthOnError(_status: number, code?: string): boolean {
  if (code === 'LOGIN_REQUIRED') return true;
  if (code && ENTITLEMENT_ERROR_CODES.has(code)) return false;
  return code === 'LOGIN_REQUIRED' || code === 'TOKEN_EXPIRED' || code === 'INVALID_TOKEN';
}

class ApiService {
  /** Per-tab Bearer token (sessionStorage). Backend prefers Bearer over cookie so each tab keeps its own user after refresh. Set on login, restored on load, cleared on logout/401. */
  private bearerToken: string | null = null;

  constructor() {
    this.restoreTokenFromStorage();
  }

  private restoreTokenFromStorage(): void {
    if (typeof sessionStorage === 'undefined') return;
    try {
      const stored = sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
      if (stored) this.bearerToken = stored;
    } catch {
      // ignore
    }
  }

  private clearAuthToken(): void {
    this.bearerToken = null;
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  }

  private setAuthToken(token: string): void {
    this.bearerToken = token;
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
      } catch {
        // ignore
      }
    }
  }

  // Generic request method
  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    attempt = 0
  ): Promise<ApiResponse<T>> {
    const retryUnavailable = async (result: ApiResponse<T>): Promise<ApiResponse<T>> => {
      if (attempt > 0) return result;
      await new Promise((resolve) => setTimeout(resolve, 800));
      return this.request<T>(endpoint, options, attempt + 1);
    };

    const base = getApiBaseUrl();
    const url = `${base}${endpoint}`;
    const isFormData = options.body instanceof FormData;
    const headers: HeadersInit = {
      ...(!isFormData && { 'Content-Type': 'application/json' }),
      ...options.headers,
    };
    // Ensure multipart: never send Content-Type for FormData so browser sets multipart/form-data with boundary
    if (isFormData) {
      delete (headers as Record<string, string>)['Content-Type'];
    }

    // Auth: Bearer (per-tab, primary) so multiple tabs can stay as different users; cookie is fallback (new tab, cross-origin)
    if (this.bearerToken && !endpoint.includes('/auth/login') && !endpoint.includes('/auth/validate')) {
      (headers as Record<string, string>)['Authorization'] = `Bearer ${this.bearerToken}`;
    }

    try {
      // Add timeout for fetch requests
      // Validate endpoint needs shorter timeout to avoid Vercel 30s limit
      const isApplicationRequest = endpoint.includes('/loan-applications') && options.method === 'POST';
      const isGetRequest = !options.method || options.method === 'GET';
      
      // Validate endpoint: 50s timeout (Fly.io backend has no 30s limit, n8n webhook can be slow)
      // Login, validate: 120s (cold start + multiple n8n webhooks: User Accounts, Clients, KAM Users, etc.)
      // Application creation: 60s
      // NBFC file uploads: 120s (large PDFs on slow networks)
      // PAN lookup: 150s (external bureau/n8n can take a long time)
      // GET requests (incl /auth/me): 90s for n8n-backed endpoints
      // Other requests: 30s timeout
      const isAuthRequest = endpoint.includes('/auth/login') || endpoint.includes('/auth/validate');
      const isAuthMe = endpoint.includes('/auth/me');
      const isNBFCUpload = endpoint.includes('/nbfc/tools/raad') || endpoint.includes('/nbfc/tools/pager');
      const isDocumentUpload = endpoint.includes('/documents/upload');
      const isDoPdfStore = endpoint.includes('/do-pdf/store');
      const isPanLookupRequest =
        endpoint.includes('/client/pan-lookup') ||
        endpoint.includes('/pan-lookup') ||
        endpoint.includes('/bureau/softpull');
      const timeoutMs = isAuthRequest ? 120000
        : isAuthMe ? 90000
        : isPanLookupRequest ? 150000
        : isApplicationRequest ? 60000
        : isNBFCUpload ? 120000
        : isDocumentUpload ? 120000
        : isDoPdfStore ? 120000
        : isGetRequest ? 55000
        : 30000;
      
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      
      let response: Response;
      try {
        response = await fetch(url, {
          ...options,
          headers,
          credentials: 'include', // Include cookies (HTTP-only cookies for auth)
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
      } catch (fetchError: any) {
        clearTimeout(timeoutId);
        if (fetchError.name === 'AbortError') {
          throw new Error(`Request timed out after ${timeoutMs / 1000} seconds. The server may be experiencing high load.`);
        }
        throw fetchError;
      }

      // Check if response has content
      const contentType = response.headers.get('content-type');
      const text = await response.text();
      
      // If response is empty, return error
      if (!text || text.trim().length === 0) {
        return {
          success: false,
          error: `Empty response from server (${response.status} ${response.statusText})`,
        };
      }

      // Check if response is HTML (likely a 404 page or error page)
      const isHtml = contentType?.includes('text/html') || text.trim().startsWith('<!DOCTYPE') || text.trim().startsWith('<!doctype') || text.trim().startsWith('<html');
      
      if (isHtml) {
        defaultLogger.error('Server returned HTML response', {
          endpoint,
          url,
          status: response.status,
          contentType,
          responsePreview: text.substring(0, 500),
        });

        const unavailable: ApiResponse<T> = {
          success: false,
          error: 'Server is temporarily unavailable. Please retry.',
          error_type: 'server_unavailable',
        };
        if (response.status >= 500) return retryUnavailable(unavailable);
        return unavailable;
      }

      // Try to parse as JSON
      let data;
      try {
        data = JSON.parse(text);
      } catch (_parseError) {
        // If not JSON, return the text as error
        defaultLogger.error('Failed to parse JSON response', {
          endpoint,
          status: response.status,
          contentType,
          responsePreview: text.substring(0, 200),
        });
        return {
          success: false,
          error: `Invalid JSON response from server (${response.status}): ${text.substring(0, 100)}${text.length > 100 ? '...' : ''}`,
        };
      }

      if (!response.ok) {
        const errorCode = typeof data?.code === 'string' ? data.code : undefined;
        const stepFailed = data?.error_type === 'STEP_FAILED';
        if (response.status >= 500 && !stepFailed) {
          return retryUnavailable({
            success: false,
            error: 'Server is temporarily unavailable. Please retry.',
            error_type: 'server_unavailable',
          });
        }
        if (shouldClearAuthOnError(response.status, errorCode)) {
          this.clearAuthToken();
        }
        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            error: data.error || `Authentication failed (${response.status}).`,
            code: errorCode,
            error_type: typeof data.error_type === 'string' ? data.error_type : undefined,
          };
        }
        // Pass through validation payload (missingFields, formatErrors) for 400 responses
        const errorPayload: ApiResponse<T> = {
          success: false,
          error: data.error || `HTTP ${response.status}: ${response.statusText}`,
          code: typeof data.code === 'string' ? data.code : undefined,
          error_type: typeof data.error_type === 'string' ? data.error_type : undefined,
          errors: Array.isArray(data.errors) ? data.errors : undefined,
          step: typeof data.step === 'string' ? data.step : undefined,
          resume: data.resume,
        };
        if (data.missingFields !== undefined || data.formatErrors !== undefined) {
          (errorPayload as any).data = {
            ...(data.missingFields !== undefined && { missingFields: data.missingFields }),
            ...(data.formatErrors !== undefined && { formatErrors: data.formatErrors }),
          };
        }
        return errorPayload;
      }

      // Respect explicit API contract even on 2xx: do not treat logical failures as success.
      if (data && typeof data === 'object' && 'success' in data && data.success === false) {
        const errorPayload: ApiResponse<T> = {
          success: false,
          error: data.error || `Request failed for ${endpoint}`,
        };
        if (data.missingFields !== undefined || data.formatErrors !== undefined) {
          (errorPayload as any).data = {
            ...(data.missingFields !== undefined && { missingFields: data.missingFields }),
            ...(data.formatErrors !== undefined && { formatErrors: data.formatErrors }),
          };
        }
        return errorPayload;
      }

      const result: ApiResponse<T> & { _debug?: unknown } = {
        success: true,
        data: data.data || data,
      };
      if (data._debug !== undefined) (result as any)._debug = data._debug;
      return result;
    } catch (error: any) {
      const currentBase = getApiBaseUrl();
      defaultLogger.error('API request error', {
        endpoint,
        url,
        baseUrl: currentBase,
        error: error.message,
        stack: error.stack,
      });

      // Track error for monitoring
      if (error instanceof Error) {
        const currentUrl = typeof window !== 'undefined' ? window.location.href : 'non-browser-context';
        errorTracker.captureException(error, {
          url: currentUrl,
          metadata: {
            endpoint,
            baseUrl: currentBase,
          },
        });
      }
      
      // Provide more specific error messages
      let errorMessage = 'Network error';
      
      if (error.message?.includes('Failed to fetch') || error.message?.includes('NetworkError')) {
        const isRelativeUrl = currentBase.startsWith('/') || !currentBase.includes('://');
        const isNBFCUploadFailure = endpoint.includes('/nbfc/tools/raad') || endpoint.includes('/nbfc/tools/pager');

        if (isRelativeUrl) {
          errorMessage = `Cannot connect to backend API. Set VITE_API_BASE_URL to your API host if not using same-origin /api.\n\nCurrent base URL: ${currentBase}`;
        } else {
          const origin = typeof window !== 'undefined' ? window.location.origin : '';
          const corsHint = endpoint.includes('/auth/login')
            ? `\n\nFor login at ${origin || 'this site'}: the backend CORS_ORIGIN (Fly.io) must include your frontend URL. Run:\n  fly secrets set CORS_ORIGIN="${origin || 'https://lms.sevenfincorp.com'}" --app seven-render\nThen Fly will redeploy automatically.`
            : '';
          const uploadHint = isNBFCUploadFailure
            ? `\n\nFor PDF uploads: try smaller file sizes, check your internet connection, and ensure your origin (${origin || 'this site'}) is allowed in backend CORS_ORIGIN.`
            : '';
          errorMessage = `Cannot connect to backend API at ${url}. This could be due to:\n- Network connectivity issues\n- CORS configuration (backend must allow your frontend origin)\n- Server is down or unreachable\n- Missing VITE_API_BASE_URL environment variable\n\nPlease check your network connection and try again.${corsHint}${uploadHint}`;
        }
      } else if (error.message?.includes('JSON.parse')) {
        errorMessage = `Invalid response from server. The API may not be responding correctly.`;
      } else if (error.message) {
        errorMessage = error.message;
      }
      
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 800));
        return this.request<T>(endpoint, options, attempt + 1);
      }

      return {
        success: false,
        error: errorMessage,
        error_type: 'server_unavailable',
      };
    }
  }

  /**
   * Login with email and password.
   * Token is set in HTTP-only cookie by server; also stored in memory for Bearer fallback when cookies blocked.
   */
  async login(email: string, password: string): Promise<ApiResponse<{ user: UserContext; token?: string }>> {
    const response = await this.request<{ user: UserContext; token?: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    if (response.success && response.data?.token) {
      this.setAuthToken(response.data.token);
    }
    return response;
  }

  /**
   * Request password reset email. Backend sends link if account exists (no user enumeration).
   */
  async forgotPassword(email: string): Promise<ApiResponse<{ message?: string }>> {
    return this.request<{ message?: string }>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  }

  /**
   * Set new password using token from reset email link.
   */
  async resetPassword(token: string, newPassword: string): Promise<ApiResponse<{ message?: string }>> {
    return this.request<{ message?: string }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    });
  }

  /**
   * Get current user from /auth/me.
   * Requires valid auth cookie.
   */
  async getMe(): Promise<ApiResponse<UserContext>> {
    return this.request<UserContext>('/auth/me', { method: 'GET' });
  }

  /**
   * Logout - clears auth cookie on server and in-memory Bearer token.
   */
  async logout(): Promise<ApiResponse<{ message: string }>> {
    this.clearAuthToken();
    return this.request<{ message: string }>('/auth/logout', { method: 'POST' });
  }

  /**
   * Update current user's profile (name, phone, company)
   */
  async updateProfile(payload: { name?: string; phone?: string; company?: string }): Promise<ApiResponse> {
    return this.request('/auth/me/profile', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Update current user's settings (self-service, works for all roles including Client and KAM)
   */
  async updateMySettings(settings: object): Promise<ApiResponse> {
    return this.request('/auth/me/settings', {
      method: 'PATCH',
      body: JSON.stringify({ settings }),
    });
  }

  /**
   * Update user settings by ID (Credit/Admin only - for managing other users)
   */
  async updateUserSettings(userId: string, settings: object): Promise<ApiResponse> {
    return this.request(`/user-accounts/${userId}/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ settings }),
    });
  }

  /**
   * List all user accounts (admin/credit_team)
   * @param fresh - If true, bypass cache (use after creating a new user)
   */
  async listUserAccounts(fresh = false): Promise<
    ApiResponse<Array<{ id: string; username: string; role: string; associatedProfile?: string; lastLogin?: string; accountStatus?: string }>>
  > {
    const query = fresh ? '?fresh=true' : '';
    return this.request(`/user-accounts${query}`);
  }

  /**
   * Create user account (credit_team/admin)
   */
  async createUserAccount(payload: {
    username: string;
    password: string;
    role: string;
    associatedProfile?: string;
    accountStatus?: string;
  }): Promise<ApiResponse<{ id: string; username: string; role: string; accountStatus: string }>> {
    return this.request('/user-accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Create a dealer login from the password and KYC details the KAM entered.
   */
  async createDealer(payload: {
    clientName: string;
    primaryContactName: string;
    email: string;
    password: string;
    enabledModules: string[];
    products: string;
    commissionRate: number;
    status: string;
    kyc: {
      tradeName: string;
      dealerName: string;
      dealerContact: string;
      gstNumber: string;
      dealerPan: string;
      kycVerified: boolean;
      kycVerifiedDate: string;
      notes: string;
      address: string;
      city: string;
      state: string;
      pincode: string;
      bankName: string;
      accountNumber: string;
      ifsc: string;
      nameInBank: string;
      selectedDealerDisplay: string;
    };
    resume?: { clientId: string; clientRecordId: string; kycRecordId: string };
  }): Promise<ApiResponse<{
    clientId: string;
    clientRecordId: string;
    kycRecordId: string;
    kycRecord: string;
    dealerId: string;
    email: string;
    name: string;
    role: string;
  }>> {
    return this.request('/users/create-dealer', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Get single user account
   */
  async getUserAccount(id: string): Promise<
    ApiResponse<{ id: string; username: string; role: string; associatedProfile?: string; lastLogin?: string; accountStatus?: string }>
  > {
    return this.request(`/user-accounts/${id}`);
  }

  /**
   * Update user account (admin/credit_team)
   */
  async updateUserAccount(
    id: string,
    data: { accountStatus?: string; role?: string; associatedProfile?: string }
  ): Promise<ApiResponse> {
    return this.request(`/user-accounts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * List NBFC partners
   */
  async listNBFCPartners(): Promise<
    ApiResponse<Array<{ id: string; lenderId?: string; lenderName: string; contactPerson?: string; contactEmailPhone?: string; addressRegion?: string; active: boolean }>>
  > {
    return this.request('/nbfc-partners');
  }

  /**
   * Get single NBFC partner
   */
  async getNBFCPartner(id: string): Promise<
    ApiResponse<{ id: string; lenderId?: string; lenderName: string; contactPerson?: string; contactEmailPhone?: string; addressRegion?: string; active: boolean }>
  > {
    return this.request(`/nbfc-partners/${id}`);
  }

  /**
   * Create NBFC partner (admin/credit_team)
   */
  async createNBFCPartner(data: {
    lenderName: string;
    contactPerson?: string;
    contactEmailPhone?: string;
    addressRegion?: string;
    active?: boolean;
  }): Promise<ApiResponse<{ id: string }>> {
    return this.request('/nbfc-partners', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Update NBFC partner (admin/credit_team)
   */
  async updateNBFCPartner(
    id: string,
    data: { lenderName?: string; contactPerson?: string; contactEmailPhone?: string; addressRegion?: string; active?: boolean }
  ): Promise<ApiResponse> {
    return this.request(`/nbfc-partners/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Soft-deactivate NBFC partner (sets active: false). Credit/Admin only.
   */
  async deleteNBFCPartner(id: string): Promise<ApiResponse> {
    return this.request(`/nbfc-partners/${id}`, { method: 'DELETE' });
  }

  // ==================== CLIENT ENDPOINTS ====================

  /**
   * Get client dashboard
   */
  async getClientDashboard(): Promise<ApiResponse<DashboardSummary>> {
    return this.request<DashboardSummary>('/client/dashboard');
  }

  /**
   * Get form configuration for client
   */
  async getFormConfig(productId?: string): Promise<ApiResponse<any[]>> {
    const url = productId ? `/client/form-config?productId=${productId}` : '/client/form-config';
    return this.request<any[]>(url);
  }

  /**
   * Get form config with debug diagnostics (temporary - for form loading debug)
   */
  async getFormConfigDebug(productId?: string): Promise<ApiResponse<any[]>> {
    const url = productId ? `/client/form-config-debug?productId=${productId}` : '/client/form-config-debug';
    return this.request<any[]>(url);
  }

  /**
   * Get list of product IDs that have configured forms for the client
   */
  async getConfiguredProducts(): Promise<ApiResponse<string[]>> {
    return this.request<string[]>('/client/configured-products');
  }

  /**
   * Get the CIBIL-score → (ROI%, PF%) band matrix (cached, n8n-synced).
   */
  async getCibilRateMatrix(): Promise<ApiResponse<CibilRateBand[]>> {
    return this.request<CibilRateBand[]>('/config/cibil-rate-matrix');
  }

  /**
   * Get vehicle make/model options for a selected product (client-scoped RBAC).
   */
  async getClientVehicles(productId: string): Promise<
    ApiResponse<Array<{ vehicleId: string; make: string; model: string; requestedLoanAmount: string }>>
  > {
    return this.request<Array<{ vehicleId: string; make: string; model: string; requestedLoanAmount: string }>>(
      `/client/vehicles?productId=${encodeURIComponent(productId)}`
    );
  }

  /**
   * Get dealer KYC profile for the logged-in client (B2C EV dealer auto-fill).
   */
  async getClientKyc(): Promise<ApiResponse<ClientKycDealerProfile>> {
    return this.request<ClientKycDealerProfile>('/client/kyc');
  }

  /**
   * Lookup borrower details by PAN (B2C EV stage-1 autofill).
   */
  async lookupBorrowerPan(payload: {
    mobileNumber: string;
    panNumber: string;
    fullName: string;
    borrowerEmail?: string | null;
    target?: 'borrower' | 'coApplicant' | 'guarantor';
  }): Promise<
    ApiResponse<{
      formDataPatch: Record<string, string>;
      lookupAt: string;
    }>
  > {
    return this.request<{ formDataPatch: Record<string, string>; lookupAt: string }>(
      '/client/pan-lookup',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  }

  /**
   * Fetch webhook-provided link pool (client scoped endpoint).
   */
  async getClientLinkPool(): Promise<ApiResponse<Array<string | ClientLinkPoolItem>>> {
    return this.request<Array<string | ClientLinkPoolItem>>('/client/link-pool');
  }

  /**
   * Mark selected webhook link as consumed for client flow.
   */
  async consumeClientLink(link: string): Promise<ApiResponse<{ link: string; marked: boolean }>> {
    return this.request<{ link: string; marked: boolean }>('/client/link-pool/consume', {
      method: 'POST',
      body: JSON.stringify({ link }),
    });
  }

  /**
   * Create a new query (client only - client raises query to KAM)
   */
  async createClientQuery(
    applicationId: string,
    payload: {
      message: string;
      requestKind?: 'b2c_compliance' | 'b2c_do';
      itemId?: 'vkyc' | 'loanAgreement' | 'enach';
    }
  ): Promise<
    ApiResponse<{ queryId: string; formDataPatchApplied?: boolean; formDataPatchError?: string }>
  > {
    return this.request<{ queryId: string; formDataPatchApplied?: boolean; formDataPatchError?: string }>(
      `/loan-applications/${applicationId}/queries`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Reply to a query
   */
  async replyToQuery(
    applicationId: string,
    queryId: string,
    message: string,
    options?: {
      b2cFulfillment?: {
        action: 'compliance_fulfill' | 'compliance_unmark' | 'do_fulfill' | 'do_clear_request';
        itemId?: 'vkyc' | 'loanAgreement' | 'enach';
      };
    }
  ): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/queries/${queryId}/reply`, {
      method: 'POST',
      body: JSON.stringify({
        message,
        reply: message,
        b2cFulfillment: options?.b2cFulfillment,
      }),
    });
  }

  // ==================== LOAN APPLICATIONS ====================

  /**
   * Create new loan application
   */
  async createApplication(data: {
    productId: string;
    applicantName?: string;
    requestedLoanAmount?: number;
    formData?: Record<string, any>;
    saveAsDraft?: boolean;
    clientSubmissionId?: string;
    // Legacy format support
    borrowerIdentifiers?: {
      pan?: string;
      name?: string;
    };
  }): Promise<ApiResponse<{ 
    loanApplicationId: string; 
    fileId: string; 
    status?: string;
    warnings?: string[]; // Module 2: Validation warnings
    duplicateFound?: { fileId: string; status: string } | null; // Module 2: Duplicate detection
    missingFields?: Array<{ fieldId: string; label: string }>; // Validation errors for missing required fields
    formatErrors?: Array<{ fieldId: string; message: string }>; // Format validation errors (e.g. PAN)
  }>> {
    return this.request('/loan-applications', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async validateApplicationSubmission(data: {
    productId: string;
    applicantName?: string;
    requestedLoanAmount?: number;
    formData?: Record<string, any>;
    clientSubmissionId?: string;
    borrowerIdentifiers?: {
      pan?: string;
      name?: string;
    };
  }): Promise<ApiResponse<{
    warnings?: string[];
    duplicateFound?: { fileId: string; status: string } | null;
    missingFields?: Array<{ fieldId: string; label: string }>;
    formatErrors?: Array<{ fieldId: string; message: string }>;
  }>> {
    return this.request('/loan-applications', {
      method: 'POST',
      body: JSON.stringify({
        ...data,
        saveAsDraft: false,
        validateOnly: true,
      }),
    });
  }

  /**
   * Update application form data
   */
  async updateApplicationForm(
    applicationId: string,
    formData: Record<string, any>
  ): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/form`, {
      method: 'POST',
      body: JSON.stringify({ formData }),
    });
  }

  /**
   * Upload a document to OneDrive and return a share link for storage in Form Data / Documents.
   */
  async uploadDocument(input: {
    file: Blob;
    fileName: string;
    fieldId: string;
    loanApplicationId?: string;
    folderPath?: string;
  }): Promise<
    ApiResponse<{
      fieldId: string;
      fileName: string;
      shareLink: string;
      fileId: string;
      webUrl: string;
    }>
  > {
    const formData = new FormData();
    formData.append('file', input.file, input.fileName);
    formData.append('fieldId', input.fieldId);
    formData.append('fileName', input.fileName);
    if (input.loanApplicationId) {
      formData.append('loanApplicationId', input.loanApplicationId);
    }
    if (input.folderPath) {
      formData.append('folderPath', input.folderPath);
    }

    return this.request('/documents/upload', {
      method: 'POST',
      body: formData,
      headers: {},
    });
  }

  /**
   * Submit application for review
   */
  async submitApplication(
    applicationId: string,
    payload?: {
      clientSubmissionId?: string;
      formData?: Record<string, any>;
      applicantName?: string;
      productId?: string;
      requestedLoanAmount?: number | string;
    }
  ): Promise<
    ApiResponse<{
      fileId?: string;
      status?: string;
      warnings?: string[];
      duplicateFound?: { fileId: string; status: string } | null;
      missingFields?: Array<{ fieldId: string; label: string; displayKey?: string }>;
      formatErrors?: Array<{ fieldId: string; message: string }>;
    }>
  > {
    return this.request(`/loan-applications/${applicationId}/submit`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  }

  /**
   * Withdraw application (client only)
   */
  async withdrawApplication(applicationId: string): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/withdraw`, {
      method: 'POST',
    });
  }

  async proceedSevenOne(applicationId: string): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/proceed-seven-one`, {
      method: 'POST',
    });
  }

  async getCibilChances(
    cibil: number,
    loanProduct: string,
    applicant?: Record<string, string | number | boolean>
  ): Promise<
    ApiResponse<{
      score: number;
      label: string;
      recommendedLender?: string | null;
      recommendedLenderROI?: number | null;
    }>
  > {
    const params = new URLSearchParams({
      cibil: String(cibil),
      loanProduct,
    });
    if (applicant) {
      for (const [key, value] of Object.entries(applicant)) {
        if (value == null || value === '') continue;
        params.set(key, String(value));
      }
    }
    return this.request(`/config/cibil-chances?${params.toString()}`);
  }

  /**
   * List loan applications (filtered by role)
   */
  async listApplications(params?: {
    status?: string;
    /** Comma-separated canonical LoanStatus keys */
    statusIn?: string;
    loanProductId?: string;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
    unmapped?: boolean;
    clientId?: string;
    /** When true, backend bypasses n8n GET cache */
    forceRefresh?: boolean;
  }): Promise<ApiResponse<LoanApplication[]>> {
    const queryParams = new URLSearchParams();
    if (params?.status) queryParams.append('status', params.status);
    if (params?.statusIn) queryParams.append('statusIn', params.statusIn);
    if (params?.loanProductId) queryParams.append('loanProductId', params.loanProductId);
    if (params?.dateFrom) queryParams.append('dateFrom', params.dateFrom);
    if (params?.dateTo) queryParams.append('dateTo', params.dateTo);
    if (params?.search) queryParams.append('search', params.search);
    if (params?.unmapped) queryParams.append('unmapped', 'true');
    if (params?.clientId) queryParams.append('clientId', params.clientId);
    if (params?.forceRefresh) queryParams.append('forceRefresh', 'true');

    const query = queryParams.toString();
    return this.request<LoanApplication[]>(
      `/loan-applications${query ? `?${query}` : ''}`
    );
  }

  /**
   * Get single loan application
   */
  async getApplication(applicationId: string): Promise<ApiResponse<LoanApplication>> {
    return this.request<LoanApplication>(`/loan-applications/${applicationId}`);
  }

  // ==================== KAM ENDPOINTS ====================

  /**
   * Get KAM dashboard
   */
  async getKAMDashboard(forceRefresh: boolean = false): Promise<ApiResponse<DashboardSummary>> {
    const url = forceRefresh ? '/kam/dashboard?forceRefresh=true' : '/kam/dashboard';
    return this.request<DashboardSummary>(url);
  }

  /**
   * List clients (KAM or Credit Team)
   * Automatically uses the correct endpoint based on user role
   */
  async listClients(forceRefresh: boolean = false): Promise<ApiResponse<any[]>> {
    // Try to get user role from token or use KAM endpoint as default
    // The backend will handle role-based routing
    const url = forceRefresh ? '/kam/clients?forceRefresh=true' : '/kam/clients';
    return this.request<any[]>(url);
  }

  /**
   * List clients (Credit Team only)
   */
  async listCreditClients(): Promise<ApiResponse<any[]>> {
    return this.request<any[]>('/credit/clients');
  }

  /**
   * Get client details (Credit Team only)
   */
  async getCreditClient(clientId: string): Promise<ApiResponse<any>> {
    return this.request<any>(`/credit/clients/${clientId}`);
  }

  /**
   * Assign KAM to client (Credit Team only)
   */
  async assignKAMToClient(clientId: string, kamId: string | null): Promise<ApiResponse<any>> {
    return this.request<any>(`/credit/clients/${clientId}/assign-kam`, {
      method: 'POST',
      body: JSON.stringify({ kamId }),
    });
  }

  /**
   * List KAM users (Credit Team only)
   */
  async listKAMUsers(): Promise<ApiResponse<any[]>> {
    return this.request<any[]>('/credit/kam-users');
  }

  /**
   * Create new client
   */
  async createClient(data: {
    name: string;
    contactPerson?: string;
    email: string;
    phone: string;
    commissionRate?: string;
    enabledModules?: string[];
    modules?: string[];
  }): Promise<ApiResponse<{ clientId: string; userId: string; tempPassword?: string }>> {
    // Map modules to enabledModules for backend compatibility
    const payload = {
      name: data.name,
      contactPerson: data.contactPerson || data.name,
      email: data.email,
      phone: data.phone,
      commissionRate: data.commissionRate,
      enabledModules: data.enabledModules || data.modules || [],
    };
    return this.request('/kam/clients', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Update client modules
   */
  async updateClientModules(
    clientId: string,
    payload: { enabledModules?: string[]; commissionRate?: number; modules?: Record<string, boolean> }
  ): Promise<ApiResponse> {
    const body =
      payload.enabledModules != null
        ? { enabledModules: payload.enabledModules, commissionRate: payload.commissionRate }
        : { modules: payload.modules };
    return this.request(`/kam/clients/${clientId}/modules`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /**
   * Get form mappings for client (Credit Team only)
   */
  async getFormMappings(clientId: string): Promise<ApiResponse> {
    return this.request(`/credit/clients/${clientId}/form-mappings`);
  }

  /**
   * Get form mappings for client (Public - for form links)
   */
  async getPublicFormMappings(clientId: string): Promise<ApiResponse> {
    return this.request(`/public/clients/${clientId}/form-mappings`);
  }

  /**
   * Get full form config for client (Public - for form links)
   * Returns categories with fields from Form Fields table.
   */
  async getPublicFormConfig(clientId: string, productId?: string): Promise<ApiResponse<any[]>> {
    const url = productId
      ? `/public/clients/${clientId}/form-config?productId=${productId}`
      : `/public/clients/${clientId}/form-config`;
    return this.request<any[]>(url);
  }

  /**
   * Create form mapping (single or bulk)
   * Module 1: Added productId support for linking form config to loan products
   */
  async createFormMapping(
    clientId: string,
    data: {
      category?: string;
      isRequired?: boolean;
      displayOrder?: number;
      modules?: string[] | Array<{ moduleId: string; includedFieldIds: string[] }>; // Bulk: string[] (legacy) or object with field IDs
      productId?: string; // Module 1: Optional loan product ID
    }
  ): Promise<ApiResponse> {
    return this.request(`/kam/clients/${clientId}/form-mappings`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Create Form Link row for a client (Credit Team only)
   */
  async createFormLink(
    clientId: string,
    data: { formLink?: string; productId?: string; mappingId: string }
  ): Promise<ApiResponse> {
    return this.request(`/credit/clients/${clientId}/form-links`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Create Record Title row (Credit Team only)
   */
  async createRecordTitle(data: {
    mappingId: string;
    recordTitle: string;
    displayOrder?: number;
    isRequired?: boolean;
  }): Promise<ApiResponse> {
    return this.request('/credit/record-titles', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Get Record Titles for a Mapping ID (Credit Team only)
   */
  async getRecordTitles(mappingId: string): Promise<ApiResponse<any[]>> {
    return this.request(`/credit/record-titles?mappingId=${encodeURIComponent(mappingId)}`);
  }

  /**
   * Patch Form Link (Credit Team only)
   */
  async patchFormLink(
    id: string,
    data: { clientId?: string; formLink?: string; productId?: string; mappingId?: string }
  ): Promise<ApiResponse> {
    return this.request(`/credit/form-links/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Delete Form Link (Credit Team only)
   */
  async deleteFormLink(id: string): Promise<ApiResponse> {
    return this.request(`/credit/form-links/${id}`, { method: 'DELETE' });
  }

  /**
   * Patch Record Title (Credit Team only)
   */
  async patchRecordTitle(
    id: string,
    data: { mappingId?: string; recordTitle?: string; displayOrder?: number; isRequired?: boolean }
  ): Promise<ApiResponse> {
    return this.request(`/credit/record-titles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Delete Record Title (Credit Team only)
   */
  async deleteRecordTitle(id: string): Promise<ApiResponse> {
    return this.request(`/credit/record-titles/${id}`, { method: 'DELETE' });
  }

  /**
   * Get Product Documents for a product (Credit Team - product-centric form config)
   */
  async getProductDocuments(productId: string): Promise<ApiResponse<any[]>> {
    return this.request(`/credit/products/${encodeURIComponent(productId)}/product-documents`);
  }

  /**
   * Get product form config for editing (sections with nested fields from Loan Products)
   */
  async getProductFormConfigEdit(productId: string): Promise<
    ApiResponse<{
      productId: string;
      productName: string;
      id: string;
      sections: Array<{
        sectionNum: number | string;
        enabled: boolean;
        name: string;
        fields: Array<{ key: string; label: string; enabled: boolean }>;
      }>;
    }>
  > {
    return this.request(`/credit/products/${encodeURIComponent(productId)}/form-config-edit`);
  }

  /**
   * Patch product form config (Section N, Field N) in Loan Products
   */
  async patchProductFormConfig(
    productId: string,
    data: {
      sections: Array<{
        sectionNum: number | string;
        enabled: boolean;
        name: string;
        fields: Array<{ key: string; label: string; enabled: boolean }>;
      }>;
    }
  ): Promise<ApiResponse> {
    return this.request(`/credit/products/${encodeURIComponent(productId)}/form-config`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Create Product Document (Credit Team only)
   */
  async createProductDocument(data: {
    productId: string;
    recordTitle: string;
    displayOrder?: number;
    isRequired?: boolean;
  }): Promise<ApiResponse> {
    return this.request('/credit/product-documents', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Patch Product Document (Credit Team only)
   */
  async patchProductDocument(
    id: string,
    data: { productId?: string; recordTitle?: string; displayOrder?: number; isRequired?: boolean }
  ): Promise<ApiResponse> {
    return this.request(`/credit/product-documents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Delete Product Document (Credit Team only)
   */
  async deleteProductDocument(id: string): Promise<ApiResponse> {
    return this.request(`/credit/product-documents/${id}`, { method: 'DELETE' });
  }

  /**
   * List KAM's applications
   */
  async listKAMApplications(params?: {
    status?: string;
    search?: string;
  }): Promise<ApiResponse<LoanApplication[]>> {
    const queryParams = new URLSearchParams();
    if (params?.status) queryParams.append('status', params.status);
    if (params?.search) queryParams.append('search', params.search);

    const query = queryParams.toString();
    return this.request<LoanApplication[]>(
      `/kam/loan-applications${query ? `?${query}` : ''}`
    );
  }

  /**
   * Edit application (KAM)
   */
  async editApplication(
    applicationId: string,
    updates: { formData?: Record<string, unknown>; notes?: string }
  ): Promise<ApiResponse> {
    return this.request(`/kam/loan-applications/${applicationId}/edit`, {
      method: 'POST',
      body: JSON.stringify(updates),
    });
  }

  /**
   * Get client details (KAM) — modules, commission rate, etc.
   */
  async getKAMClient(clientId: string): Promise<
    ApiResponse<{
      id: string;
      clientId?: string;
      enabledModules?: string[];
      commissionRate?: number | null;
    }>
  > {
    return this.request(`/kam/clients/${clientId}`);
  }

  /**
   * Get assigned loan products for a client (KAM)
   */
  async getClientAssignedProducts(clientId: string): Promise<ApiResponse<string[]>> {
    return this.request<string[]>(`/kam/clients/${clientId}/assigned-products`);
  }

  /**
   * Assign loan products to a client (KAM)
   */
  async assignProductsToClient(
    clientId: string,
    productIds: string[]
  ): Promise<ApiResponse<string[]>> {
    return this.request<string[]>(`/kam/clients/${clientId}/assigned-products`, {
      method: 'PUT',
      body: JSON.stringify({ productIds }),
    });
  }

  async getKAMClientKyc(clientId: string): Promise<ApiResponse<ClientKycDealerProfile>> {
    return this.request<ClientKycDealerProfile>(`/kam/clients/${clientId}/kyc`);
  }

  async getKAMClientFormConfig(
    clientId: string,
    productId: string
  ): Promise<ApiResponse<Array<Record<string, unknown>>>> {
    return this.request<Array<Record<string, unknown>>>(
      `/kam/clients/${clientId}/form-config?productId=${encodeURIComponent(productId)}`
    );
  }

  async getKAMClientConfiguredProducts(clientId: string): Promise<ApiResponse<string[]>> {
    return this.request<string[]>(`/kam/clients/${clientId}/configured-products`);
  }

  async getKAMClientVehicles(
    clientId: string,
    productId: string
  ): Promise<ApiResponse<Array<Record<string, unknown>>>> {
    return this.request<Array<Record<string, unknown>>>(
      `/kam/clients/${clientId}/vehicles?productId=${encodeURIComponent(productId)}`
    );
  }

  async getKAMClientLinkPool(clientId: string): Promise<ApiResponse<Array<string | ClientLinkPoolItem>>> {
    return this.request<Array<string | ClientLinkPoolItem>>(`/kam/clients/${clientId}/link-pool`);
  }

  async kamPanLookup(
    applicationId: string,
    body: Record<string, unknown>
  ): Promise<ApiResponse<{ formDataPatch: Record<string, string>; lookupAt: string }>> {
    return this.request(`/kam/loan-applications/${applicationId}/pan-lookup`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async kamB2cComplianceAction(
    applicationId: string,
    body: { itemId: 'vkyc' | 'loanAgreement' | 'enach'; action: 'fulfill' | 'unmark' | 'clear_request' }
  ): Promise<ApiResponse> {
    return this.request(`/kam/loan-applications/${applicationId}/b2c/compliance`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** Backend-owned bureau soft pull (CRIF). The backend enforces consent + cache; the browser never calls the bureau. */
  async bureauSoftpull(body: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> {
    return this.request('/bureau/softpull', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async bureauProvider(): Promise<ApiResponse<{ ok: boolean; provider: string; cache_days: number }>> {
    return this.request('/bureau/provider', { method: 'GET' });
  }

  /** Dealer requested a Video KYC link → nudge the KAM (notification + dashboard). */
  async notifyVkycRequested(body: { file_id: string; borrower_name: string; mobile: string }): Promise<ApiResponse<{ ok: boolean }>> {
    return this.request('/vkyc/requested', { method: 'POST', body: JSON.stringify(body) });
  }

  /** Text the saved VKYC link to the customer on WhatsApp (backend → wa_send_text tool). */
  async sendVkycLink(fileId: string): Promise<ApiResponse<{ ok: boolean; sent: boolean; reason?: string; error?: string }>> {
    return this.request('/vkyc/send-link', { method: 'POST', body: JSON.stringify({ file_id: fileId }) });
  }

  /** Fintree lender journey — backend owns every toolbox call; this only moves JSON. */
  async fintreePost<T = Record<string, unknown>>(path: string, body: Record<string, unknown>): Promise<ApiResponse<T>> {
    return this.request(`/fintree${path}`, { method: 'POST', body: JSON.stringify(body) });
  }

  async fintreeGet<T = Record<string, unknown>>(path: string, query: Record<string, string> = {}): Promise<ApiResponse<T>> {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== '')).toString();
    return this.request(`/fintree${path}${qs ? `?${qs}` : ''}`, { method: 'GET' });
  }

  async storeGeneratedDoPdf(body: {
    url: string;
    fileName: string;
  }): Promise<ApiResponse<{ url: string; fileName: string }>> {
    return this.request('/kam/do-pdf/store', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async kamB2cDoRequestAction(
    applicationId: string,
    body: {
      action: 'fulfill' | 'clear_request' | 'save_checklist';
      notes?: string;
      rejectionReason?: string;
      doApproval?: {
        checklist: string[];
        approvedBy: string;
        approvedAt: string;
        doUrl?: string;
        doFileName?: string;
        doGeneratedAt?: string;
      };
    }
  ): Promise<ApiResponse> {
    return this.request(`/kam/loan-applications/${applicationId}/b2c/do-request`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * Raise query to client (KAM)
   */
  async raiseQueryToClient(
    applicationId: string,
    payload: {
      message: string;
      fieldsRequested?: string[];
      documentsRequested?: string[];
    }
  ): Promise<ApiResponse> {
    return this.request(`/kam/loan-applications/${applicationId}/queries`, {
      method: 'POST',
      body: JSON.stringify({
        message: payload.message,
        query: payload.message,
        fieldsRequested: payload.fieldsRequested,
        documentsRequested: payload.documentsRequested,
      }),
    });
  }

  /**
   * Forward application to credit (KAM)
   */
  async forwardToCredit(
    applicationId: string,
    payload?: { notes?: string; assignedCreditAnalystId?: string }
  ): Promise<ApiResponse> {
    return this.request(`/kam/loan-applications/${applicationId}/forward-to-credit`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  }

  /**
   * Update application status (KAM)
   */
  async updateKAMApplicationStatus(
    applicationId: string,
    status: string,
    notes?: string
  ): Promise<ApiResponse> {
    return this.request(`/kam/loan-applications/${applicationId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status, notes }),
    });
  }

  // ==================== CREDIT TEAM ENDPOINTS ====================

  /**
   * Get credit team dashboard
   */
  async getCreditDashboard(forceRefresh: boolean = false): Promise<ApiResponse<DashboardSummary>> {
    const url = forceRefresh ? '/credit/dashboard?forceRefresh=true' : '/credit/dashboard';
    return this.request<DashboardSummary>(url);
  }

  /**
   * Get applications in Sent to NBFC that are past SLA (for follow-up).
   */
  async getCreditSlaPastDue(): Promise<
    ApiResponse<{ items: Array<{ fileId: string; applicationId?: string; sentAt: string; daysPastSLA: number }> }>
  > {
    return this.request<{ items: Array<{ fileId: string; applicationId?: string; sentAt: string; daysPastSLA: number }> }>(
      '/credit/sla-past-due'
    );
  }

  /**
   * List all applications (Credit)
   */
  async listCreditApplications(params?: {
    status?: string;
    search?: string;
  }): Promise<ApiResponse<LoanApplication[]>> {
    const queryParams = new URLSearchParams();
    if (params?.status) queryParams.append('status', params.status);
    if (params?.search) queryParams.append('search', params.search);

    const query = queryParams.toString();
    return this.request<LoanApplication[]>(
      `/credit/loan-applications${query ? `?${query}` : ''}`
    );
  }

  /**
   * Get single application (Credit)
   */
  async getCreditApplication(applicationId: string): Promise<ApiResponse<LoanApplication>> {
    return this.request<LoanApplication>(`/credit/loan-applications/${applicationId}`);
  }

  /**
   * Raise query to KAM (Credit)
   */
  async raiseQueryToKAM(
    applicationId: string,
    query: string
  ): Promise<ApiResponse> {
    return this.request(`/credit/loan-applications/${applicationId}/queries`, {
      method: 'POST',
      body: JSON.stringify({ query }),
    });
  }

  /**
   * Update application status (Credit only - for approved, rejected, credit_query_with_kam, sent_to_nbfc, etc.)
   * Retries once after 2.5s on 404-like failures to mitigate serverless cold-start (timeout, HTML fallback, etc.).
   * Retry sends the same payload (idempotent); no double-apply of state changes.
   * Timeouts: auth/create 60s, GET 55s, others 30s (see request() in this file).
   */
  async updateCreditApplicationStatus(
    applicationId: string,
    status: string,
    notes?: string
  ): Promise<ApiResponse> {
    const endpoint = `/credit/loan-applications/${applicationId}/status`;
    const opts = { method: 'POST' as const, body: JSON.stringify({ status, notes }) };
    const result = await this.request(endpoint, opts);
    const err = result.error ?? '';
    const shouldRetry =
      !result.success &&
      (err.includes('Endpoint not found') ||
        err.includes('Server returned HTML') ||
        err.includes('timed out') ||
        err.includes('HTTP 404') ||
        err.includes('Empty response'));
    if (shouldRetry) {
      await new Promise((r) => setTimeout(r, 2500));
      return this.request(endpoint, opts);
    }
    return result;
  }

  /**
   * Mark application in negotiation
   */
  async markInNegotiation(applicationId: string): Promise<ApiResponse> {
    return this.request(`/credit/loan-applications/${applicationId}/mark-in-negotiation`, {
      method: 'POST',
    });
  }

  /**
   * Assign NBFCs to application
   */
  async assignNBFCs(
    applicationId: string,
    nbfcIdsOrAssignments: string[] | PrioritizedNBFCAssignment[]
  ): Promise<ApiResponse> {
    const hasStructuredAssignments =
      Array.isArray(nbfcIdsOrAssignments) &&
      nbfcIdsOrAssignments.length > 0 &&
      typeof nbfcIdsOrAssignments[0] === 'object' &&
      nbfcIdsOrAssignments[0] !== null &&
      'priority' in nbfcIdsOrAssignments[0];

    const body = hasStructuredAssignments
      ? { assignments: nbfcIdsOrAssignments }
      : { nbfcIds: nbfcIdsOrAssignments };

    return this.request(`/credit/loan-applications/${applicationId}/assign-nbfcs`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * KAM selects a lender without sending the file to NBFC.
   */
  async selectKamLender(
    applicationId: string,
    nbfcId: string,
    recommendedLender?: string
  ): Promise<ApiResponse<{ nbfcId: string; lenderName: string; status: string }>> {
    return this.request(`/kam/loan-applications/${applicationId}/select-lender`, {
      method: 'POST',
      body: JSON.stringify({
        nbfcId,
        ...(recommendedLender ? { recommendedLender } : {}),
      }),
    });
  }

  /**
   * Capture NBFC decision
   */
  async captureNBFCDecision(
    applicationId: string,
    data: {
      nbfcId: string;
      decision: string;
      decisionDate: string;
      remarks?: string;
      approvedAmount?: string;
      rejectionReason?: string;
      clarificationMessage?: string;
    }
  ): Promise<ApiResponse> {
    return this.request(`/credit/loan-applications/${applicationId}/nbfc-decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Close/archive application (Credit team / admin)
   */
  async closeApplication(applicationId: string, notes?: string): Promise<ApiResponse> {
    return this.request(`/credit/loan-applications/${applicationId}/close`, {
      method: 'POST',
      body: JSON.stringify(notes ? { notes } : {}),
    });
  }

  /**
   * Mark application as disbursed (Credit team)
   */
  async markDisbursed(
    applicationId: string,
    data: {
      disbursedAmount: string;
      disbursedDate: string;
    }
  ): Promise<ApiResponse> {
    return this.request(`/credit/loan-applications/${applicationId}/mark-disbursed`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Mark application as disbursed (NBFC)
   */
  async markDisbursedNBFC(
    applicationId: string,
    data: {
      disbursedAmount: string;
      disbursedDate: string;
    }
  ): Promise<ApiResponse> {
    return this.request(`/nbfc/loan-applications/${applicationId}/mark-disbursed`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Get all payout requests (Credit)
   */
  async getPayoutRequests(): Promise<ApiResponse<PayoutRequest[]>> {
    return this.request<PayoutRequest[]>('/credit/payout-requests');
  }

  /**
   * Approve payout request
   * @param approvedAmount - Required by backend for the negative ledger entry
   * @param note - Optional note for the payout
   */
  async approvePayout(
    payoutRequestId: string,
    approvedAmount: number,
    note?: string
  ): Promise<ApiResponse> {
    return this.request(`/credit/payout-requests/${payoutRequestId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ approvedAmount, note }),
    });
  }

  /**
   * Reject payout request
   */
  async rejectPayout(
    payoutRequestId: string,
    reason: string
  ): Promise<ApiResponse> {
    return this.request(`/credit/payout-requests/${payoutRequestId}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  // ==================== NBFC ENDPOINTS ====================

  /**
   * Get NBFC dashboard
   */
  async getNBFCDashboard(forceRefresh: boolean = false): Promise<ApiResponse<DashboardSummary>> {
    const url = forceRefresh ? '/nbfc/dashboard?forceRefresh=true' : '/nbfc/dashboard';
    return this.request<DashboardSummary>(url);
  }

  /**
   * List assigned applications (NBFC)
   */
  async listNBFCApplications(): Promise<ApiResponse<LoanApplication[]>> {
    return this.request<LoanApplication[]>('/nbfc/loan-applications');
  }

  /**
   * Get single application (NBFC)
   */
  async getNBFCApplication(applicationId: string): Promise<ApiResponse<LoanApplication>> {
    return this.request<LoanApplication>(`/nbfc/loan-applications/${applicationId}`);
  }

  /**
   * Record NBFC decision
   */
  /**
   * Get predefined NBFC rejection reasons for the decision modal
   */
  async getNbfcRejectionReasons(): Promise<ApiResponse<Array<{ value: string; label: string }>>> {
    return this.request<Array<{ value: string; label: string }>>('/nbfc/rejection-reasons');
  }

  async recordNBFCDecision(
    applicationId: string,
    data: {
      lenderDecisionStatus: string; // 'Approved' | 'Rejected' | 'Needs Clarification'
      lenderDecisionRemarks: string; // Required for Rejected, optional for others
      approvedAmount?: number; // Optional: for approved decisions
    }
  ): Promise<ApiResponse> {
    return this.request(`/nbfc/loan-applications/${applicationId}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // NBFC AI Tools
  async getNBFCToolsHistory(): Promise<
    ApiResponse<{ jobs: Array<{ id: string; tool: string; date: string; status: string; reportUrl?: string }> }>
  > {
    return this.request('/nbfc/tools/history');
  }

  async getNBFCToolsJobStatus(jobId: string): Promise<
    ApiResponse<{
      status: string;
      stage?: string | null;
      reportUrl?: string | null;
      loanApplicationId?: string | null;
      error?: string | null;
    }>
  > {
    return this.request(`/nbfc/tools/jobs/${jobId}/status`);
  }

  /** List all RAAD IDs (POST with no body). Returns array of { id, status, error?, html?, pdfUrl? } */
  async listRAADIds(): Promise<
    ApiResponse<Array<{ id?: string; status?: string; error?: string; html?: string; pdfUrl?: string }>>
  > {
    return this.request('/nbfc/tools/raad/request-data', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /** Fetch RAAD report for a single loanApplicationId (tile click) */
  async requestRAADData(loanApplicationId: string): Promise<ApiResponse<unknown>> {
    return this.request('/nbfc/tools/raad/request-data', {
      method: 'POST',
      body: JSON.stringify({ loanApplicationId }),
    });
  }

  async submitRAADJob(formData: FormData): Promise<ApiResponse<{ jobId?: string; loanApplicationId?: string }>> {
    return this.request('/nbfc/tools/raad', {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set Content-Type for multipart
    });
  }

  async submitPAGERJob(formData: FormData): Promise<ApiResponse<{ jobId: string }>> {
    return this.request('/nbfc/tools/pager', {
      method: 'POST',
      body: formData,
      headers: {},
    });
  }

  async submitQueryDrafter(payload: {
    roughQuery: string;
    tone?: 'formal' | 'urgent' | 'polite';
    documentText?: string;
    loanApplicationId?: string;
  }): Promise<ApiResponse<{ draftedQuery: string }>> {
    return this.request('/nbfc/tools/query-drafter', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async raiseNBFCQuery(applicationId: string, payload: { message: string }): Promise<ApiResponse> {
    return this.request(`/nbfc/loan-applications/${applicationId}/queries`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // ==================== COMMISSION LEDGER ====================

  /**
   * Get client commission ledger
   */
  async getClientLedger(forceRefresh: boolean = false): Promise<ApiResponse<ClientLedgerResponse>> {
    const url = forceRefresh ? '/clients/me/ledger?forceRefresh=true' : '/clients/me/ledger';
    return this.request<ClientLedgerResponse>(url);
  }

  /**
   * Get KAM ledger for a managed client (read-only view)
   */
  async getKAMLedger(clientId: string): Promise<ApiResponse<KAMLedgerResponse>> {
    return this.request<KAMLedgerResponse>(`/kam/ledger?clientId=${encodeURIComponent(clientId)}`);
  }

  /**
   * Create manual credit ledger entry (Credit team)
   */
  async createCreditLedgerEntry(data: {
    clientId: string;
    loanFile?: string;
    date?: string;
    disbursedAmount?: number;
    commissionRate?: number;
    payoutAmount: number;
    description?: string;
  }): Promise<ApiResponse> {
    return this.request('/credit/ledger/entries', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Flag ledger entry for dispute (Credit team)
   */
  async flagCreditLedgerDispute(ledgerEntryId: string, reason: string): Promise<ApiResponse> {
    return this.request(`/credit/ledger/${ledgerEntryId}/flag-dispute`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  /**
   * Resolve ledger entry dispute (Credit team)
   */
  async resolveCreditLedgerDispute(
    ledgerEntryId: string,
    data: { resolved: boolean; adjustedAmount?: number; notes?: string }
  ): Promise<ApiResponse> {
    return this.request(`/credit/ledger/${ledgerEntryId}/resolve-dispute`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Get credit ledger (all entries, optional filters). Credit Team or Admin.
   */
  async getCreditLedger(params?: {
    clientId?: string;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<ApiResponse<CreditLedgerResponse>> {
    const searchParams = new URLSearchParams();
    if (params?.clientId) searchParams.set('clientId', params.clientId);
    if (params?.dateFrom) searchParams.set('dateFrom', params.dateFrom);
    if (params?.dateTo) searchParams.set('dateTo', params.dateTo);
    const query = searchParams.toString();
    return this.request<CreditLedgerResponse>(
      query ? `/credit/ledger?${query}` : '/credit/ledger'
    );
  }

  /**
   * Create ledger query/dispute
   */
  async createLedgerQuery(
    ledgerEntryId: string,
    message: string
  ): Promise<ApiResponse> {
    return this.request(`/clients/me/ledger/${ledgerEntryId}/query`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
  }

  /**
   * Flag ledger entry for payout request
   */
  async flagLedgerPayout(ledgerEntryId: string): Promise<ApiResponse> {
    return this.request(`/clients/me/ledger/${ledgerEntryId}/flag-payout`, {
      method: 'POST',
    });
  }

  /**
   * Create payout request
   */
  async createPayoutRequest(data: { amount?: number; full?: boolean }): Promise<ApiResponse> {
    return this.request('/clients/me/payout-requests', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Get client payout requests
   */
  async getClientPayoutRequests(): Promise<ApiResponse<PayoutRequest[]>> {
    return this.request<PayoutRequest[]>('/clients/me/payout-requests');
  }

  // ==================== REPORTS ====================

  /**
   * Generate daily summary report
   */
  async generateDailySummary(date?: string, emailRecipients?: string[]): Promise<ApiResponse> {
    return this.request('/reports/daily/generate', {
      method: 'POST',
      body: JSON.stringify({ date, emailRecipients }),
    });
  }

  /**
   * Get daily summary report by date
   */
  async getDailySummary(date: string): Promise<ApiResponse> {
    return this.request(`/reports/daily/${date}`);
  }

  /**
   * Get latest daily summary report (single most recent)
   */
  async getLatestDailySummary(): Promise<ApiResponse<any>> {
    return this.request('/reports/daily/latest');
  }

  /**
   * List daily summary reports (last N reports)
   */
  async listDailySummaries(limit?: number): Promise<ApiResponse<any[]>> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request<any[]>(`/reports/daily/list${query}`);
  }

  /**
   * Ledger report: entries in date range with optional client filter, totals and entry counts
   */
  async getLedgerReport(params: { from: string; to: string; clientId?: string }): Promise<ApiResponse<any>> {
    const q = new URLSearchParams({ from: params.from, to: params.to });
    if (params.clientId) q.set('clientId', params.clientId);
    return this.request(`/reports/ledger?${q.toString()}`);
  }

  /**
   * Client-wise report: per-client commission breakdown in date range
   */
  async getClientWiseReport(params: { from: string; to: string }): Promise<ApiResponse<any>> {
    const q = new URLSearchParams({ from: params.from, to: params.to });
    return this.request(`/reports/client-wise?${q.toString()}`);
  }

  /**
   * Date-range report: daily-summary-style metrics over [from, to]
   */
  async getDateRangeReport(params: { from: string; to: string }): Promise<ApiResponse<any>> {
    const q = new URLSearchParams({ from: params.from, to: params.to });
    return this.request(`/reports/date-range?${q.toString()}`);
  }

  /**
   * Commission report: monthly payout, payin, net, and transaction counts
   */
  async getCommissionReport(params: { from: string; to: string }): Promise<ApiResponse<any>> {
    const q = new URLSearchParams({ from: params.from, to: params.to });
    return this.request(`/reports/commission?${q.toString()}`);
  }

  // ==================== AUDIT LOGS ====================

  /**
   * Get file audit log
   */
  async getFileAuditLog(applicationId: string): Promise<ApiResponse<AuditLogEntry[]>> {
    return this.request<AuditLogEntry[]>(`/loan-applications/${applicationId}/audit-log`);
  }

  /**
   * Get queries for an application (grouped into threads)
   */
  async getQueries(applicationId: string): Promise<ApiResponse<any[]>> {
    return this.request<any[]>(`/loan-applications/${applicationId}/queries`);
  }

  /**
   * Edit own query (within allowed time window). Only the query author can edit.
   */
  async updateQuery(applicationId: string, queryId: string, message: string): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/queries/${queryId}`, {
      method: 'PATCH',
      body: JSON.stringify({ message }),
    });
  }

  /**
   * Resolve a query
   */
  async resolveQuery(applicationId: string, queryId: string, resolutionMessage?: string): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/queries/${queryId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resolutionMessage }),
    });
  }

  /**
   * Get admin activity log (optional filters via query params)
   */
  async getAdminActivityLog(params?: {
    dateFrom?: string;
    dateTo?: string;
    performedBy?: string;
    actionType?: string;
    targetEntity?: string;
  }): Promise<ApiResponse> {
    const searchParams = new URLSearchParams();
    if (params?.dateFrom) searchParams.set('dateFrom', params.dateFrom);
    if (params?.dateTo) searchParams.set('dateTo', params.dateTo);
    if (params?.performedBy) searchParams.set('performedBy', params.performedBy);
    if (params?.actionType) searchParams.set('actionType', params.actionType);
    if (params?.targetEntity) searchParams.set('targetEntity', params.targetEntity);
    const query = searchParams.toString();
    const url = query ? `/admin/activity-log?${query}` : '/admin/activity-log';
    return this.request(url);
  }

  // ==================== AI SUMMARY ====================

  /**
   * Generate AI file summary
   */
  async generateAISummary(applicationId: string): Promise<ApiResponse> {
    return this.request(`/loan-applications/${applicationId}/generate-summary`, {
      method: 'POST',
    });
  }

  /**
   * Get AI file summary
   */
  async getAISummary(applicationId: string): Promise<ApiResponse<{ summary: string }>> {
    return this.request<{ summary: string }>(`/loan-applications/${applicationId}/summary`);
  }

  // ==================== FORM CATEGORIES (DEPRECATED) ====================
  // Form config now uses Form Link + Record Titles. Use Form Configuration page (Credit Team).

  /**
   * List form categories
   * @deprecated Form Categories is deprecated. Use Form Link + Record Titles via Form Configuration page.
   */
  async listFormCategories(): Promise<ApiResponse<FormCategory[]>> {
    return this.request<FormCategory[]>('/form-categories');
  }

  /**
   * Get single form category
   * @deprecated Form Categories is deprecated. Use Form Link + Record Titles.
   */
  async getFormCategory(categoryId: string): Promise<ApiResponse<FormCategory>> {
    return this.request<FormCategory>(`/form-categories/${categoryId}`);
  }

  /**
   * Create form category
   * @deprecated Form Categories is deprecated. Use Form Link + Record Titles.
   */
  async createFormCategory(data: {
    categoryName: string;
    description?: string;
    displayOrder?: number;
    active?: boolean;
  }): Promise<ApiResponse<FormCategory>> {
    return this.request<FormCategory>('/form-categories', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Update form category
   * @deprecated Form Categories is deprecated. Use Form Link + Record Titles.
   */
  async updateFormCategory(
    categoryId: string,
    data: Partial<FormCategory>
  ): Promise<ApiResponse> {
    return this.request(`/form-categories/${categoryId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Delete form category
   * @deprecated Form Categories is deprecated. Use Form Link + Record Titles.
   */
  async deleteFormCategory(categoryId: string): Promise<ApiResponse> {
    return this.request(`/form-categories/${categoryId}`, {
      method: 'DELETE',
    });
  }

  // ==================== NOTIFICATIONS ====================

  /**
   * Get notifications for current user
   */
  async getNotifications(options?: {
    unreadOnly?: boolean;
    limit?: number;
    forceRefresh?: boolean;
  }): Promise<ApiResponse<any[]>> {
    const params = new URLSearchParams();
    if (options?.unreadOnly) {
      params.append('unreadOnly', 'true');
    }
    if (options?.limit) {
      params.append('limit', options.limit.toString());
    }
    if (options?.forceRefresh) {
      params.append('forceRefresh', 'true');
    }
    const queryString = params.toString();
    const url = queryString ? `/notifications?${queryString}` : '/notifications';
    return this.request<any[]>(url);
  }

  /**
   * Get unread notification count
   */
  async getUnreadNotificationCount(): Promise<ApiResponse<{ unreadCount: number }>> {
    return this.request<{ unreadCount: number }>('/notifications/unread-count');
  }

  /**
   * Mark notification as read
   */
  async markNotificationAsRead(notificationId: string): Promise<ApiResponse> {
    return this.request(`/notifications/${notificationId}/read`, {
      method: 'POST',
    });
  }

  /**
   * Mark all notifications as read
   */
  async markAllNotificationsAsRead(): Promise<ApiResponse> {
    return this.request('/notifications/mark-all-read', {
      method: 'POST',
    });
  }

  // ==================== LOAN PRODUCTS ====================

  /**
   * List loan products
   */
  async listLoanProducts(
    activeOnly?: boolean,
    forceRefresh: boolean = false
  ): Promise<ApiResponse<Array<{
    id: string;
    productId: string;
    productName: string;
    description?: string;
    ICONS?: unknown;
    iconUrl?: string;
    active: boolean;
    requiredDocumentsFields?: string;
    applicableStatuses?: Array<{ key: string; label: string; order: number }>;
    assignedKamIds?: string[];
    assignedKamNames?: string[];
  }>>> {
    const params = new URLSearchParams();
    if (activeOnly) params.append('activeOnly', 'true');
    if (forceRefresh) params.append('forceRefresh', 'true');
    const query = params.toString();
    return this.request(`/loan-products${query ? `?${query}` : ''}`);
  }

  /**
   * Get single loan product
   */
  async getLoanProduct(productId: string): Promise<ApiResponse<{
    id: string;
    productId: string;
    productName: string;
    description?: string;
    ICONS?: unknown;
    iconUrl?: string;
    active: boolean;
    requiredDocumentsFields?: string;
    applicableStatuses?: Array<{ key: string; label: string; order: number }>;
    assignedKamIds?: string[];
    assignedKamNames?: string[];
  }>> {
    return this.request(`/loan-products/${productId}`);
  }

  // ==================== CREDIT TEAM USERS ====================

  /**
   * List credit team users
   */
  async listCreditTeamUsers(): Promise<ApiResponse<CreditTeamUser[]>> {
    return this.request<CreditTeamUser[]>('/credit-team-users');
  }

  /**
   * Get single credit team user
   */
  async getCreditTeamUser(userId: string): Promise<ApiResponse<CreditTeamUser>> {
    return this.request<CreditTeamUser>(`/credit-team-users/${userId}`);
  }

  /**
   * Create credit team user
   */
  async createCreditTeamUser(data: {
    name: string;
    email: string;
    phone: string;
    role?: string;
    status?: string;
  }): Promise<ApiResponse<CreditTeamUser>> {
    return this.request<CreditTeamUser>('/credit-team-users', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Update credit team user
   */
  async updateCreditTeamUser(
    userId: string,
    data: Partial<CreditTeamUser>
  ): Promise<ApiResponse> {
    return this.request(`/credit-team-users/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Delete credit team user
   */
  async deleteCreditTeamUser(userId: string): Promise<ApiResponse> {
    return this.request(`/credit-team-users/${userId}`, {
      method: 'DELETE',
    });
  }

  // ==================== ROLE-BASED ACCESS HELPERS ====================

  hasRole(_requiredRoles: UserRole[]): boolean {
    return true;
  }

  async getUserRole(): Promise<UserRole | null> {
    return null;
  }

  canAccess(_requiredRole: UserRole): Promise<boolean> {
    return Promise.resolve(false);
  }
}

// Export singleton instance
export const apiService = new ApiService();

// All types and interfaces are already exported above

