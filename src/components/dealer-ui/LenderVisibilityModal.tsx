/**
 * Dealer login check: "You are not visible to all lenders."
 *
 * Once per session, a CLIENT user's standing at each lender is read through the backend
 * (GET /api/fintree/dealer/visibility — read-only at Fintree). When any lender can't see the
 * dealer, this modal shows with ONE action: Contact KAM, which raises a query to their KAM.
 * Backward compatible: when Fintree is not armed the backend answers applicable:false and
 * nothing renders.
 */

import React, { useEffect, useState } from 'react';
import { ShieldAlert, CheckCircle2 } from 'lucide-react';
import { useAuth } from '../../auth/AuthContext';
import { apiService } from '../../services/api';
import { Modal, ModalHeader, ModalBody } from '../ui/Modal';
import { Button } from '../ui/Button';

type Visibility = {
  applicable: boolean;
  visible_to_all: boolean;
  lenders: Array<{ name: string; display?: string; status: string | null; visible: boolean; reason: string | null }>;
  kam_contacted_at: string | null;
};

const SESSION_KEY = 'sf.lenderVisibility.checked';

function reasonText(r: string | null): string {
  if (r === 'not_registered') return 'Not yet registered with this lender';
  if (r === 'pending_approval') return 'Registered, approval pending';
  return '';
}

export const LenderVisibilityModal: React.FC = () => {
  const { user } = useAuth();
  const [vis, setVis] = useState<Visibility | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sentAt, setSentAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (user?.role !== 'client' || !user.clientId) return;
    let already = false;
    try { already = sessionStorage.getItem(SESSION_KEY) === user.clientId; } catch { already = false; }
    if (already) return;
    let cancelled = false;
    // This component sits in MainLayout, so it renders under every page: nothing it does may ever
    // throw out of the effect, or one bad call blanks the whole app.
    (async () => {
      try {
        if (typeof apiService.fintreeGet !== 'function') return;
        const res = await apiService.fintreeGet<{ visibility: Visibility }>('/dealer/visibility');
        if (cancelled) return;
        try { sessionStorage.setItem(SESSION_KEY, user.clientId ?? ''); } catch { /* ignore */ }
        const v = res.success ? res.data?.visibility : null;
        if (v && v.applicable && !v.visible_to_all) {
          setVis(v);
          setSentAt(v.kam_contacted_at);
          setOpen(true);
        }
      } catch {
        /* lender visibility is advisory — never block or break the page */
      }
    })();
    return () => { cancelled = true; };
  }, [user?.role, user?.clientId]);

  if (!open || !vis) return null;

  const contactKam = async () => {
    setBusy(true); setError(null);
    try {
      if (typeof apiService.fintreePost !== 'function') throw new Error('Not available right now.');
      const res = await apiService.fintreePost<{ contact: { sent: boolean; kam_contacted_at: string; already_sent: boolean } }>('/dealer/contact-kam', {});
      if (!res.success || !res.data?.contact) throw new Error(res.error || 'Could not reach your KAM. Please try again.');
      setSentAt(res.data.contact.kam_contacted_at);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach your KAM. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const sentRecently = sentAt ? Date.now() - Date.parse(sentAt) < 24 * 3_600_000 : false;

  return (
    <Modal isOpen={open} onClose={() => setOpen(false)} size="sm" testId="lender-visibility-modal">
      <ModalHeader onClose={() => setOpen(false)}>You are not visible to all lenders</ModalHeader>
      <ModalBody>
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-warning" aria-hidden />
          <p className="text-sm text-sf-text">
            Some lenders can't see your dealership yet, so files for their products will stop at the lender step. Your KAM completes the onboarding.
          </p>
        </div>
        <ul className="mt-4 space-y-2">
          {vis.lenders.map((l, i) => (
            <li key={l.name} className="flex items-center justify-between rounded-lg border border-sf-border px-3 py-2 text-sm">
              <span className="font-medium text-sf-text">{l.display || `Lending partner ${i + 1}`}</span>
              <span className={l.visible ? 'text-success' : 'text-sf-quiet'}>
                {l.visible ? 'Visible' : reasonText(l.reason) || l.status || 'Not visible'}
              </span>
            </li>
          ))}
        </ul>
        <div className="mt-5">
          {sentRecently ? (
            <p className="flex items-center gap-2 text-sm text-success" data-testid="lender-visibility-sent">
              <CheckCircle2 className="h-4 w-4" aria-hidden /> Sent to your KAM. They'll get back to you.
            </p>
          ) : (
            <Button variant="primary" onClick={contactKam} disabled={busy} data-testid="lender-visibility-contact-kam">
              {busy ? 'Sending…' : 'Contact KAM'}
            </Button>
          )}
          {error && <p className="mt-2 text-xs text-error">{error}</p>}
        </div>
      </ModalBody>
    </Modal>
  );
};
