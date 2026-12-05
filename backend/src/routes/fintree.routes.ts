/**
 * Fintree journey routes. The backend makes every toolbox call; the UI only renders the JourneyView.
 *
 * All POSTs take { file_id, client_id, product_id } plus the step's own fields and return
 *   200 { ok:true, journey: JourneyView }   or   4xx/5xx { ok:false, code, error }
 *
 * Dealer lock: a CLIENT user may only act on files whose client_id equals their own.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { authenticate } from '../auth/auth.middleware.js';
import { requireRole } from '../middleware/rbac.middleware.js';
import { UserRole } from '../config/constants.js';
import { defaultLogger } from '../utils/logger.js';
import * as svc from '../services/fintree/fintree.service.js';
import { normalizeApplicantType } from '../services/fintree/fintree.logic.js';

const router = Router();
router.use(authenticate);
router.use(requireRole(UserRole.CLIENT, UserRole.KAM, UserRole.CREDIT, UserRole.ADMIN));

type Ctx = { fileId: string; clientId: string; productId: string };

async function ctx(req: Request): Promise<Ctx> {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const q = req.query as Record<string, unknown>;
  const fileId = String(b.file_id ?? q.file_id ?? req.params.fileId ?? '').trim();
  const clientId = String(b.client_id ?? q.client_id ?? '').trim();
  const productId = String(b.product_id ?? q.product_id ?? '').trim();
  if (!fileId) throw new svc.FintreeError('file_id is required.', 'LOCAL_VALIDATION_ERROR');
  const user = (req as Request & { user?: { role?: string; clientId?: string | null } }).user;
  if (user?.role === UserRole.CLIENT) {
    // Dealer lock: the file must belong to this login's dealership, whatever client_id the request claims.
    await svc.assertFileOwnedBy(fileId, String(user.clientId ?? ''));
    return { fileId, clientId: String(user.clientId), productId };
  }
  return { fileId, clientId, productId };
}

function wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response, _next: NextFunction) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json({ ok: true, ...(out as object) });
    } catch (err) {
      if (err instanceof svc.FintreeError) {
        res.status(err.status).json({ ok: false, code: err.code, error: err.message, retry_after_seconds: err.env?.retry_after_seconds ?? null });
        return;
      }
      defaultLogger.error('fintree.route_error', { path: req.path, error: (err as Error).message });
      res.status(500).json({ ok: false, code: 'INTERNAL', error: 'Something went wrong. Please try again.' });
    }
  };
}

/** Is this product on the Fintree journey? Cheap; UI calls it once per file. */
router.get('/enabled', wrap(async (req) => {
  const productId = String((req.query as Record<string, unknown>).product_id ?? '');
  const { enabled, cfg } = await svc.fintreeEnabledFor(productId);
  return { enabled, product_ids: cfg.productIds, default_tenure_months: cfg.defaultTenureMonths || null, default_gps_charges: cfg.defaultGpsCharges };
}));

router.get('/consent', wrap(async () => ({ consent: await svc.getConsent() })));

router.get('/dealer', wrap(async (req) => {
  const c = ctxLoose(req);
  return { dealer: await svc.getDealerForClient(c.clientId) };
}));

router.post('/dealer/ensure', wrap(async (req) => {
  const c = ctxLoose(req);
  const row = await svc.ensureDealer(c.clientId);
  return { dealer: { dealer_id: row.dealer_id ?? null, status: row.status ?? null } };
}));

/**
 * Login-time lender check for dealers. Read-only at Fintree (dealer-get / dealer-list), never creates.
 * { applicable:false } when Fintree is not armed → the app shows nothing (backward compatible).
 */
router.get('/dealer/visibility', wrap(async (req) => {
  const c = ctxLoose(req);
  return { visibility: await svc.checkDealerVisibility(c.clientId) };
}));

/** One button: raise a query to the dealer's KAM about lender visibility (1 per 24h). */
router.post('/dealer/contact-kam', wrap(async (req) => {
  const c = ctxLoose(req);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const user = (req as Request & { user?: { email?: string; userId?: string } }).user;
  const { queryService } = await import('../services/queries/query.service.js');
  const { n8nClient } = await import('../services/airtable/n8nClient.js');
  const out = await svc.contactKamAboutVisibility(c.clientId, String(user?.email ?? user?.userId ?? 'dealer'), String(b.note ?? ''), {
    createQuery: (fileId, clientId, actor, message) => queryService.createQuery(fileId, clientId, actor, 'client', message, 'kam', 'query_raised'),
    latestFileId: async (clientId) => {
      try {
        const apps = await n8nClient.fetchTable('Loan Applications');
        const mine = (apps as Array<Record<string, unknown>>)
          .filter((a) => String(a.Client ?? '').trim() === clientId)
          .sort((a, b) => Date.parse(String(b['Last Updated'] ?? '')) - Date.parse(String(a['Last Updated'] ?? '')));
        return String(mine[0]?.['File ID'] ?? '');
      } catch { return ''; }
    },
  });
  return { contact: out };
}));

router.get('/journey', wrap(async (req) => {
  const c = await ctx(req);
  return { journey: await svc.getJourney(c.fileId, c.productId) };
}));

router.post('/otp/send', wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  const type = normalizeApplicantType(b.applicant_type) ?? 'BORROWER';
  const out = await svc.sendOtp(c.fileId, type, String(b.mobile ?? ''), String(b.name ?? ''), String(b.pan_number ?? ''));
  return { otp: out };
}));

router.post('/otp/verify', wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  const type = normalizeApplicantType(b.applicant_type) ?? 'BORROWER';
  const out = await svc.verifyOtp(c.fileId, type, String(b.otp ?? ''));
  return { otp: out, journey: await svc.getJourney(c.fileId, c.productId) };
}));

router.post('/loan/create', wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  const journey = await svc.createLoan({
    fileId: c.fileId, clientId: c.clientId, productId: c.productId,
    borrower: (b.borrower ?? {}) as svc.CreateLoanInput['borrower'],
    asset_amount: Number(b.asset_amount),
    gps_charges: b.gps_charges == null ? undefined : Number(b.gps_charges),
    processing_fee_percent: Number(b.processing_fee_percent),
  });
  return { journey };
}));

router.post('/loan/status', wrap(async (req) => ({ journey: await svc.pollStatus((await ctx(req)).fileId) })));

router.post('/loan/details', wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  return { journey: await svc.saveLoanDetails(c.fileId, c.clientId, (b.details ?? b) as svc.LoanDetailsInput) };
}));

router.post('/applicant/add', wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  return { journey: await svc.addApplicant(c.fileId, String(b.applicant_type ?? ''), (b.applicant ?? b) as svc.ApplicantInput) };
}));

router.post('/applicant/aadhaar', wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  return { journey: await svc.refreshApplicantAadhaar(c.fileId, String(b.applicant_type ?? '')) };
}));

router.post('/loan/aadhaar-link', wrap(async (req) => ({ journey: await svc.resendBorrowerAadhaar((await ctx(req)).fileId) })));

router.post('/decision/override', requireRole(UserRole.ADMIN, UserRole.CREDIT), wrap(async (req) => {
  const c = await ctx(req);
  const b = req.body as Record<string, unknown>;
  const decision = String(b.decision ?? '').toLowerCase();
  if (decision !== 'approved' && decision !== 'rejected' && decision !== '') throw new svc.FintreeError('decision must be approved, rejected or empty.', 'LOCAL_VALIDATION_ERROR');
  const user = (req as Request & { user?: { email?: string; userId?: string } }).user;
  return { journey: await svc.overrideDecision(c.fileId, decision as 'approved' | 'rejected' | '', String(user?.email ?? user?.userId ?? 'ops')) };
}));

router.post('/loan/submit', wrap(async (req) => ({ journey: await svc.submitLoan((await ctx(req)).fileId) })));

/** Ops / cron entry points (ADMIN + CREDIT). */
router.post('/sweep', requireRole(UserRole.ADMIN, UserRole.CREDIT), wrap(async () => ({ sweep: await svc.sweepLoans() })));
router.post('/dealers/sync', requireRole(UserRole.ADMIN, UserRole.CREDIT), wrap(async () => ({ sync: await svc.syncDealers() })));

/** Same dealer lock as ctx() but file_id optional. */
function ctxLoose(req: Request): { clientId: string } {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const q = req.query as Record<string, unknown>;
  const clientId = String(b.client_id ?? q.client_id ?? '').trim();
  const user = (req as Request & { user?: { role?: string; clientId?: string | null } }).user;
  if (user?.role === UserRole.CLIENT) {
    if (!user.clientId || (clientId && clientId !== user.clientId)) throw new svc.FintreeError('Not your dealership.', 'FORBIDDEN', 403);
    return { clientId: user.clientId };
  }
  if (!clientId) throw new svc.FintreeError('client_id is required.', 'LOCAL_VALIDATION_ERROR');
  return { clientId };
}

export default router;
