import React, { useState } from 'react';
import { MessageCircle, MessageSquare, Copy, Check } from 'lucide-react';
import { smsUrl, vkycMessage, whatsappUrl } from '../../lib/vkycShare';

type Props = { mobile: string; borrowerName: string; link: string; compact?: boolean };

/** WhatsApp / SMS / Copy for a VKYC link — pre-filled, no API needed. */
export const VkycShareButtons: React.FC<Props> = ({ mobile, borrowerName, link, compact = false }) => {
  const [copied, setCopied] = useState(false);
  if (!link) return null;
  const text = vkycMessage(borrowerName, link);
  const cls = compact
    ? 'inline-flex items-center gap-1 rounded-[10px] border border-dealer-border px-2.5 py-1.5 text-xs font-semibold text-dealer-navy'
    : 'inline-flex items-center gap-2 rounded-[12px] border border-dealer-navy px-3 py-2 text-sm font-semibold text-dealer-navy';
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* ignore */ }
  };
  return (
    <div className="flex flex-wrap gap-2" data-testid="vkyc-share">
      <a className={cls} href={whatsappUrl(mobile, text)} target="_blank" rel="noreferrer" data-testid="vkyc-share-whatsapp">
        <MessageCircle className="h-4 w-4" aria-hidden /> WhatsApp
      </a>
      <a className={cls} href={smsUrl(mobile, text)} data-testid="vkyc-share-sms">
        <MessageSquare className="h-4 w-4" aria-hidden /> SMS
      </a>
      <button type="button" className={cls} onClick={copy} data-testid="vkyc-share-copy">
        {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />} {copied ? 'Copied' : 'Copy message'}
      </button>
    </div>
  );
};
