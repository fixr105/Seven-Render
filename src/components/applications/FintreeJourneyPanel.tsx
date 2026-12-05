/**
 * Fintree lender journey — the dealer's view.
 *
 * Rules: the backend makes every Fintree call; this panel only shows Processing / Done / Failed
 * plus `last_user_message`. The dealer types two OTPs and whatever step 6 can't prefill. Nothing else.
 *
 * Order (fixed by Fintree): consent + borrower OTP → loan-create (PF from the offer locks here)
 * → borrower Aadhaar link + bureau (poll) → loan-details → guarantor/co-applicant OTP + Aadhaar
 * → submit → wait for Fintree credit approval (Seven docs unlock only then).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, CheckCircle2, AlertTriangle, RefreshCw } from 'lucide-react';
import { useAuth } from '../../auth/AuthContext';
import {
  FintreeApiError, fintreeAadhaarResend, fintreeApplicantAadhaar, fintreeApplicantAdd, fintreeConsent, fintreeDealer,
  fintreeJourney, fintreeLoanCreate, fintreeLoanDetails, fintreeLoanStatus, fintreeOtpSend, fintreeOtpVerify, fintreeOverrideDecision, fintreeSubmit,
} from '../../lib/fintree/api';
import {
  assetAndGpsFromForm, borrowerFromForm, formPatchFromLoanDetails, loanDetailsPrefillFromForm, missingBorrowerFields, pfPercentFromOffer, supportPersonFromForm,
  type LoanDetailsPrefill,
} from '../../lib/fintree/mapping';
import type { FintreeDealer, FintreeJourney } from '../../lib/fintree/types';
import { formatInr } from '../../lib/postSubmitEngine/canonical';

export type FintreeOffer = { amount: number; pf: number; roi: number; tenure: number };

type Props = {
  fileId: string;
  clientId: string;
  productId: string;
  formData: Record<string, unknown>;
  offer: FintreeOffer;
  defaultTenureMonths: number | null;
  /** Called on every journey change so the file carries `_meta.fintree.*` (mirror of Fintree's stage). */
  onJourney: (journey: FintreeJourney, formPatch?: Record<string, string>) => void;
  /** Fintree credit approved → Seven docs/e-sign/eNACH unlock. */
  onApproved: (journey: FintreeJourney) => void;
  onRejected: (journey: FintreeJourney, message: string) => void;
};

const LIVE_POLL_MS = 10_000;
const LIVE_POLL_MAX_MS = 10 * 60_000;
const APPROVAL_POLL_MS = 60_000;

const inputCls = 'min-h-11 w-full rounded-[12px] border border-dealer-border px-3 py-2 text-sm text-dealer-text focus:border-dealer-navy focus:outline-none focus:ring-2 focus:ring-dealer-navy';
const labelCls = 'mb-1 block text-sm font-medium text-dealer-text';
const primaryCls = 'inline-flex items-center justify-center rounded-[12px] bg-dealer-navy px-5 py-3 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50';
const secondaryCls = 'inline-flex items-center justify-center rounded-[12px] border border-dealer-border bg-dealer-surface px-5 py-3 text-sm font-semibold text-dealer-navy disabled:opacity-50';

function errMsg(e: unknown): string {
  if (e instanceof FintreeApiError) return e.message;
  return e instanceof Error ? e.message : 'Something went wrong. Please try again.';
}

function Status({ kind, children }: { kind: 'processing' | 'done' | 'failed' | 'info'; children: React.ReactNode }) {
  const icon = kind === 'processing' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
    : kind === 'done' ? <CheckCircle2 className="h-4 w-4 text-green-600" aria-hidden />
    : kind === 'failed' ? <AlertTriangle className="h-4 w-4 text-dealer-error" aria-hidden /> : null;
  return (
    <div className={`flex items-start gap-2 rounded-[12px] border p-3 text-sm ${kind === 'failed' ? 'border-dealer-error text-dealer-error' : 'border-dealer-border text-dealer-text'}`} data-testid={`fintree-status-${kind}`}>
      {icon && <span className="mt-0.5">{icon}</span>}
      <div className="post-submit-body">{children}</div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 text-sm">
      <dt className="text-dealer-text-quiet">{label}</dt>
      <dd className="font-medium text-dealer-text">{value}</dd>
    </div>
  );
}

export const FintreeJourneyPanel: React.FC<Props> = ({ fileId, clientId, productId, formData, offer, defaultTenureMonths, onJourney, onApproved, onRejected }) => {
  const { user } = useAuth();
  const ctx = useMemo(() => ({ file_id: fileId, client_id: clientId, product_id: productId }), [fileId, clientId, productId]);
  const [journey, setJourney] = useState<FintreeJourney | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consent, setConsent] = useState<{ version: string; text: string } | null>(null);
  const [consentTicked, setConsentTicked] = useState(false);
  const [otp, setOtp] = useState('');
  const [otpSentAt, setOtpSentAt] = useState<number | null>(null);
  const [resendAfter, setResendAfter] = useState(60);
  const [dealer, setDealer] = useState<FintreeDealer | null>(null);
  const [details, setDetails] = useState<LoanDetailsPrefill>(() => loanDetailsPrefillFromForm(formData));
  const [productId2, setProductId2] = useState<string>('');
  const [tenure, setTenure] = useState<number>(offer.tenure || defaultTenureMonths || 24);
  const [roi] = useState<number>(offer.roi);
  const pollStartRef = useRef<number>(0);
  const doneRef = useRef(false);

  const borrower = useMemo(() => borrowerFromForm(formData), [formData]);
  const borrowerMissing = useMemo(() => missingBorrowerFields(borrower), [borrower]);
  const support = useMemo(() => supportPersonFromForm(formData), [formData]);
  const pfPercent = useMemo(() => pfPercentFromOffer(offer, formData), [offer, formData]);
  const money = useMemo(() => assetAndGpsFromForm(offer, formData), [offer, formData]);

  const apply = useCallback((j: FintreeJourney, patch?: Record<string, string>) => {
    setJourney(j);
    onJourney(j, patch);
    if (doneRef.current) return;
    if (j.decision === 'approved') { doneRef.current = true; onApproved(j); }
    else if (j.decision === 'rejected' || j.route === 'bureau_rejected') { doneRef.current = true; onRejected(j, j.last_user_message || 'Fintree did not approve this loan.'); }
  }, [onJourney, onApproved, onRejected]);

  // Boot: current journey (resume-safe) + consent text.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const j = await fintreeJourney(ctx);
        if (cancelled) return;
        apply(j);
        if (!j.lan) {
          try { setConsent(await fintreeConsent()); } catch (e) { setError(errMsg(e)); }
        }
      } catch (e) {
        if (!cancelled) setError(errMsg(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [ctx, apply]);

  // Dealer products once we reach loan-details.
  useEffect(() => {
    if (journey?.route !== 'loan_details' || dealer) return;
    fintreeDealer(clientId).then((d) => {
      setDealer(d);
      if (d.products.length === 1) setProductId2(String(d.products[0].id));
    }).catch((e) => setError(errMsg(e)));
  }, [journey?.route, dealer, clientId]);

  // Live poll while Fintree is working (Aadhaar / bureau / final validation). 10s, max 10 min; approval wait 60s.
  const route = journey?.route;
  const waiting = route === 'aadhaar_pending' || route === 'bureau_pending' || route === 'bureau_retry' || route === 'applicant_aadhaar';
  const awaitingDecision = route === 'final_validation' || route === 'check_final' || (route === 'unknown' && Boolean(journey?.submitted_at));
  useEffect(() => {
    if (!journey?.lan || busy) return;
    if (!waiting && !awaitingDecision) return;
    if (!pollStartRef.current) pollStartRef.current = Date.now();
    const interval = awaitingDecision ? APPROVAL_POLL_MS : LIVE_POLL_MS;
    const t = setInterval(() => {
      if (!awaitingDecision && Date.now() - pollStartRef.current > LIVE_POLL_MAX_MS) return;
      fintreeLoanStatus(ctx).then(apply).catch(() => undefined);
    }, interval);
    return () => clearInterval(t);
  }, [journey?.lan, waiting, awaitingDecision, busy, ctx, apply]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };

  const secondsLeft = otpSentAt ? Math.max(0, Math.ceil((otpSentAt + resendAfter * 1000 - Date.now()) / 1000)) : 0;

  /* ---------- step 4: consent + borrower OTP → loan-create ---------- */
  const sendBorrowerOtp = () => run(async () => {
    const r = await fintreeOtpSend(ctx, 'BORROWER', borrower.mobile, `${borrower.first_name} ${borrower.last_name}`.trim(), borrower.pan_number);
    setResendAfter(r.resend_after_seconds || 60); setOtpSentAt(Date.now()); setOtp('');
  });
  const verifyAndCreate = () => run(async () => {
    await fintreeOtpVerify(ctx, 'BORROWER', otp);
    const j = await fintreeLoanCreate(ctx, borrower, money.asset_amount, pfPercent, money.gps_charges);
    setOtp(''); setOtpSentAt(null);
    apply(j);
  });

  /* ---------- step 5 helpers ---------- */
  const refresh = () => run(async () => { apply(await fintreeLoanStatus(ctx)); });
  const resendAadhaar = () => run(async () => { apply(await fintreeAadhaarResend(ctx)); });

  /* ---------- step 6: loan-details ---------- */
  const detailsMissing = useMemo(() => {
    const m: string[] = [];
    if (!details.customer_name_as_per_bank) m.push('Name as per bank');
    if (!details.customer_bank_name) m.push('Bank name');
    if (!details.customer_account_number) m.push('Account number');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(details.bank_ifsc_code.toUpperCase())) m.push('IFSC');
    if (!productId2) m.push('Product');
    if (!tenure || tenure < 3) m.push('Tenure');
    return m;
  }, [details, productId2, tenure]);
  const saveDetails = () => run(async () => {
    const payload = { ...details, bank_ifsc_code: details.bank_ifsc_code.toUpperCase(), interest_rate: roi, loan_tenure: tenure, selected_product_id: productId2 };
    const j = await fintreeLoanDetails(ctx, payload);
    apply(j, formPatchFromLoanDetails(payload));
  });

  /* ---------- step 7: guarantor / co-applicant ---------- */
  const supportType = support?.type ?? 'CO_APPLICANT';
  const supportRow = journey?.applicants.find((a) => a.applicant_type === supportType) ?? null;
  const sendSupportOtp = () => run(async () => {
    if (!support) throw new Error('Add a guarantor or co-applicant in the form first.');
    const r = await fintreeOtpSend(ctx, support.type, support.applicant.mobile, support.applicant.name, support.applicant.pan_number);
    setResendAfter(r.resend_after_seconds || 60); setOtpSentAt(Date.now()); setOtp('');
  });
  const verifyAndAddSupport = () => run(async () => {
    if (!support) return;
    await fintreeOtpVerify(ctx, support.type, otp);
    const j = await fintreeApplicantAdd(ctx, support.type, support.applicant);
    setOtp(''); setOtpSentAt(null);
    apply(j);
  });
  const refreshSupportAadhaar = () => run(async () => { apply(await fintreeApplicantAadhaar(ctx, supportType)); });

  /* ---------- step 8: submit ---------- */
  const submit = () => run(async () => { apply(await fintreeSubmit(ctx)); });

  /* ---------- credit-team override ---------- */
  const canOverride = user?.role === 'credit_team' || user?.role === 'admin';
  const override = (d: 'approved' | 'rejected' | '') => run(async () => { apply(await fintreeOverrideDecision(ctx, d)); });

  if (loading) return <Status kind="processing">Checking lender status…</Status>;

  const header = journey?.lan ? (
    <dl className="mb-4 space-y-1 rounded-[12px] border border-dealer-border bg-dealer-surface-soft p-3">
      <Row label="Fintree LAN" value={journey.lan} />
      {journey.amounts.loan_amount != null && <Row label="Loan amount (locked)" value={formatInr(journey.amounts.loan_amount)} />}
      {journey.amounts.processing_fee != null && <Row label="Processing fee (incl. GST)" value={formatInr(journey.amounts.processing_fee)} />}
      {journey.bureau_status && <Row label="Lender bureau" value={journey.bureau_status} />}
      {journey.stage && <Row label="Lender stage" value={journey.stage} />}
    </dl>
  ) : null;

  const errorBox = (error || journey?.last_user_message) && !busy ? (
    <div className="mt-3"><Status kind="failed">{error || journey?.last_user_message}</Status></div>
  ) : null;

  const otpBox = (onSend: () => void, onVerify: () => void, who: string, masked: string) => (
    <div className="space-y-3" data-testid={`fintree-otp-${who.toLowerCase().replace(/\s+/g, '-')}`}>
      {!otpSentAt ? (
        <button type="button" className={primaryCls} onClick={onSend} disabled={busy}>Send OTP to {who} ({masked})</button>
      ) : (
        <>
          <label className={labelCls} htmlFor="fintree-otp">OTP sent to {who} ({masked})</label>
          <input id="fintree-otp" inputMode="numeric" autoComplete="one-time-code" className={inputCls} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 8))} placeholder="Enter OTP" />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primaryCls} onClick={onVerify} disabled={busy || otp.length < 4}>{busy ? 'Processing…' : 'Verify & continue'}</button>
            <button type="button" className={secondaryCls} onClick={onSend} disabled={busy || secondsLeft > 0}>{secondsLeft > 0 ? `Resend in ${secondsLeft}s` : 'Resend OTP'}</button>
          </div>
        </>
      )}
    </div>
  );

  /* ---------- render by route ---------- */
  let body: React.ReactNode;
  const r = journey?.route ?? 'not_started';

  if (!journey?.lan) {
    body = (
      <div className="space-y-4">
        <dl className="space-y-1 rounded-[12px] border border-dealer-border p-3">
          <Row label="Amount to dealer" value={formatInr(money.asset_amount)} />
          <Row label="GPS / IoT (incl. GST)" value={formatInr(money.gps_charges)} />
          <Row label="Processing fee" value={`${pfPercent}% incl. GST`} />
          <Row label="Interest" value={`${offer.roi}% p.a. reducing`} />
        </dl>
        {borrowerMissing.length > 0 && <Status kind="failed">Borrower details incomplete: {borrowerMissing.join(', ')}. Go back to the form and fill these.</Status>}
        {consent && (
          <label className="flex items-start gap-3 rounded-[12px] border border-dealer-border p-3">
            <input type="checkbox" className="mt-1" checked={consentTicked} onChange={(e) => setConsentTicked(e.target.checked)} data-testid="fintree-consent" />
            <span className="post-submit-body max-h-40 overflow-y-auto text-xs text-dealer-text">{consent.text}</span>
          </label>
        )}
        {consentTicked && borrowerMissing.length === 0 && otpBox(sendBorrowerOtp, verifyAndCreate, 'borrower', borrower.mobile.replace(/^(\d{2})\d{6}(\d{2})$/, '$1XXXXXX$2'))}
        {busy && <Status kind="processing">Creating the loan at Fintree and locking the amount…</Status>}
      </div>
    );
  } else if (r === 'aadhaar_pending' || r === 'bureau_pending' || r === 'bureau_retry') {
    body = (
      <div className="space-y-3">
        <Status kind="processing">
          {r === 'aadhaar_pending' ? <>Waiting for the borrower to complete Aadhaar KYC on their phone. The link was sent by SMS{journey.kyc_url ? <> — or open it here: <a className="underline" href={journey.kyc_url} target="_blank" rel="noreferrer">Aadhaar link</a></> : null}. Valid 72 hours.</>
            : 'Lender bureau check in progress…'}
        </Status>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryCls} onClick={refresh} disabled={busy}><RefreshCw className="mr-2 h-4 w-4" aria-hidden />Refresh</button>
          {r === 'aadhaar_pending' && <button type="button" className={secondaryCls} onClick={resendAadhaar} disabled={busy}>New Aadhaar link</button>}
        </div>
      </div>
    );
  } else if (r === 'bureau_rejected') {
    body = <Status kind="failed">{journey.last_user_message || 'The lender bureau check did not pass. This file cannot proceed with Fintree.'}</Status>;
  } else if (r === 'loan_details') {
    const products = dealer?.products ?? [];
    body = (
      <div className="space-y-4" data-testid="fintree-loan-details">
        <Status kind="done">Bureau approved{journey.bureau_score ? ` · score ${journey.bureau_score}` : ''}. Confirm the loan details.</Status>
        {dealer && !dealer.usable && <Status kind="failed">Your dealership is registered at Fintree but not yet APPROVED ({dealer.status || 'pending'}). Seven ops will follow up — you can come back to this file later.</Status>}
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label className={labelCls}>Interest (% p.a. reducing)</label><input className={inputCls} value={roi} readOnly /></div>
          <div><label className={labelCls}>Tenure (months)</label><input className={inputCls} inputMode="numeric" value={tenure} onChange={(e) => setTenure(Number(e.target.value) || 0)} /></div>
          <div className="sm:col-span-2">
            <label className={labelCls}>Vehicle / product</label>
            {products.length <= 1 ? (
              <input className={inputCls} value={products[0] ? `${products[0].e_rickshaw_model ?? ''} ${products[0].battery_name ?? ''}`.trim() || `Product ${products[0].id}` : 'Loading products…'} readOnly />
            ) : (
              <select className={inputCls} value={productId2} onChange={(e) => setProductId2(e.target.value)}>
                <option value="">Select</option>
                {products.map((p) => <option key={String(p.id)} value={String(p.id)}>{`${p.e_rickshaw_model ?? ''} ${p.battery_name ?? ''}`.trim() || `Product ${p.id}`}{p.price ? ` — ${formatInr(p.price)}` : ''}</option>)}
              </select>
            )}
          </div>
          {([
            ['customer_name_as_per_bank', 'Name as per bank'], ['customer_bank_name', 'Bank name'], ['customer_account_number', 'Account number'], ['bank_ifsc_code', 'IFSC'], ['branch_address', 'Branch'],
            ['chassis_no', 'Chassis number'], ['battery_serial_no_1', 'Battery serial 1'], ['battery_serial_no_2', 'Battery serial 2'],
            ['sales_invoice_number', 'Invoice number'], ['sales_invoice_date', 'Invoice date (YYYY-MM-DD)'],
            ['insurance_company_provider', 'Insurer'], ['insurance_policy_number', 'Policy number'], ['policy_issued_date', 'Policy date (YYYY-MM-DD)'], ['period_of_insurance', 'Insurance period'],
          ] as Array<[keyof LoanDetailsPrefill, string]>).map(([k, label]) => (
            <div key={k}><label className={labelCls} htmlFor={`ft-${k}`}>{label}</label><input id={`ft-${k}`} className={inputCls} value={String(details[k] ?? '')} onChange={(e) => setDetails({ ...details, [k]: e.target.value })} /></div>
          ))}
          {([
            ['cost_of_vehicle', 'Cost of vehicle (₹)'], ['manufacturing_year', 'Manufacturing year'], ['downpayment_paid_by_borrower', 'Downpayment (₹)'], ['vehicle_registration_cost', 'Registration cost (₹)'], ['insurance_cost', 'Insurance cost (₹)'],
          ] as Array<[keyof LoanDetailsPrefill, string]>).map(([k, label]) => (
            <div key={k}><label className={labelCls} htmlFor={`ft-${k}`}>{label}</label><input id={`ft-${k}`} className={inputCls} inputMode="numeric" value={String(details[k] ?? '')} onChange={(e) => setDetails({ ...details, [k]: Number(e.target.value.replace(/,/g, '')) || 0 })} /></div>
          ))}
        </div>
        {detailsMissing.length > 0 && <p className="text-xs text-dealer-text-quiet">Still needed: {detailsMissing.join(', ')}</p>}
        <button type="button" className={primaryCls} onClick={saveDetails} disabled={busy || detailsMissing.length > 0 || !dealer?.usable}>{busy ? 'Saving…' : 'Save loan details'}</button>
      </div>
    );
  } else if (r === 'applicants') {
    body = (
      <div className="space-y-3" data-testid="fintree-applicants">
        <Status kind="done">Loan details saved. Fintree needs the {support?.type === 'GUARANTOR' ? 'guarantor' : 'co-applicant'} to verify by OTP.</Status>
        {!support ? <Status kind="failed">No guarantor or co-applicant on this file. Add one in the form, then come back.</Status>
          : <>
              <p className="text-sm text-dealer-text">{support.applicant.name}</p>
              {otpBox(sendSupportOtp, verifyAndAddSupport, support.type === 'GUARANTOR' ? 'guarantor' : 'co-applicant', support.applicant.mobile.replace(/^(\d{2})\d{6}(\d{2})$/, '$1XXXXXX$2'))}
            </>}
      </div>
    );
  } else if (r === 'applicant_aadhaar') {
    body = (
      <div className="space-y-3">
        <Status kind="processing">Waiting for the {supportType === 'GUARANTOR' ? 'guarantor' : 'co-applicant'} to complete Aadhaar KYC{supportRow?.kyc_url ? <> — <a className="underline" href={supportRow.kyc_url} target="_blank" rel="noreferrer">Aadhaar link</a></> : null}.</Status>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryCls} onClick={refreshSupportAadhaar} disabled={busy}><RefreshCw className="mr-2 h-4 w-4" aria-hidden />Refresh</button>
          <button type="button" className={secondaryCls} onClick={refresh} disabled={busy}>Check loan status</button>
        </div>
      </div>
    );
  } else if (r === 'ready_to_submit') {
    body = (
      <div className="space-y-3">
        <Status kind="done">Everything is in. Send the file to Fintree for credit approval.</Status>
        <button type="button" className={primaryCls} onClick={submit} disabled={busy} data-testid="fintree-submit">{busy ? 'Sending…' : 'Submit to Fintree'}</button>
      </div>
    );
  } else if (r === 'final_validation' || r === 'check_final' || r === 'unknown') {
    body = (
      <div className="space-y-3">
        <Status kind="processing">Sent to Fintree{journey.submitted_at ? ` on ${new Date(journey.submitted_at).toLocaleDateString('en-IN')}` : ''}. Waiting for credit approval — documents and e-sign open automatically once Fintree approves. We check every 15 minutes.</Status>
        {journey.ops_note && <Status kind="failed">{journey.ops_note}</Status>}
        <button type="button" className={secondaryCls} onClick={refresh} disabled={busy}><RefreshCw className="mr-2 h-4 w-4" aria-hidden />Check now</button>
      </div>
    );
  } else {
    body = <Status kind="info">Lender stage: {journey.next_step || journey.stage || '—'}</Status>;
  }

  return (
    <div data-testid="fintree-journey" data-route={r}>
      {header}
      {body}
      {errorBox}
      {canOverride && journey?.lan && (
        <div className="mt-6 rounded-[12px] border border-dashed border-dealer-border p-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-dealer-text-quiet">Credit team · Fintree decision {journey.decision_override ? `(override: ${journey.decision_override})` : `(auto: ${journey.decision})`}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={secondaryCls} onClick={() => override('approved')} disabled={busy}>Mark approved</button>
            <button type="button" className={secondaryCls} onClick={() => override('rejected')} disabled={busy}>Mark rejected</button>
            {journey.decision_override && <button type="button" className={secondaryCls} onClick={() => override('')} disabled={busy}>Clear override</button>}
          </div>
        </div>
      )}
    </div>
  );
};
