/**
 * Bureau routes — the backend owns every paid bureau call.
 *
 * POST /api/bureau/softpull
 *   body: { Full_Name, Mobile_Number, PAN_Number, consent_bureau_at, application_id, requested_amount, has_bank_statement?, force? }
 *   200:  QualifyResponse ({ ok, pass, score, is_ntc, failed, applicant, cached, provider, ... })
 *   409:  { ok:false, state:'PROVIDER_NOT_CRIF' } when Config bureau_provider !== 'crif'
 */

import { Router, type Request, type Response } from 'express';
import { authenticate } from '../auth/auth.middleware.js';
import { requireRole } from '../middleware/rbac.middleware.js';
import { UserRole } from '../config/constants.js';
import { loadBureauConfig, runCrifSoftpull } from '../services/bureau/crifSoftpull.service.js';

const router = Router();

router.use(authenticate);
router.use(requireRole(UserRole.CLIENT, UserRole.KAM, UserRole.CREDIT, UserRole.ADMIN));

router.get('/provider', async (_req: Request, res: Response) => {
  try {
    const cfg = await loadBureauConfig();
    res.json({ ok: true, provider: cfg.provider, cache_days: cfg.cacheDays });
  } catch (err) {
    res.status(200).json({ ok: true, provider: 'experian', cache_days: 30, degraded: (err as Error).message });
  }
});

router.post('/softpull', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const fullName = String(b.Full_Name ?? b.full_name ?? '').trim();
  const mobile = String(b.Mobile_Number ?? b.mobile ?? '').replace(/\D/g, '').slice(-10);
  const pan = String(b.PAN_Number ?? b.pan ?? '').replace(/[\s-]/g, '').toUpperCase();
  const consentAt = String(b.consent_bureau_at ?? '').trim();

  if (!/^[6-9]\d{9}$/.test(mobile) || !/^[A-Z]{5}\d{4}[A-Z]$/.test(pan) || fullName.length < 2) {
    res.status(400).json({ ok: false, state: 'VALIDATION_ERROR', error: 'Need Full_Name, a 10-digit Mobile_Number and a valid PAN_Number.' });
    return;
  }
  if (!consentAt) {
    res.status(400).json({ ok: false, state: 'CONSENT_REQUIRED', error: 'consent_bureau_at is required before a bureau pull.' });
    return;
  }

  const cfg = await loadBureauConfig().catch(() => null);
  if (!cfg || cfg.provider !== 'crif') {
    res.status(409).json({ ok: false, state: 'PROVIDER_NOT_CRIF', error: 'Config bureau_provider is not crif.' });
    return;
  }

  const out = await runCrifSoftpull(
    {
      fullName,
      mobile,
      pan,
      consentAt,
      applicationId: String(b.application_id ?? '').trim(),
      requestedAmount: Number(String(b.requested_amount ?? '0').replace(/,/g, '')) || 0,
      hasBankStatement: b.has_bank_statement === true,
    },
    { force: b.force === true }
  );
  res.status(200).json(out);
});

export default router;
