import React, { useState } from 'react';
import { MessageCircle, MessageSquare, Copy, Check, Send, Loader2 } from 'lucide-react';
import { smsUrl, vkycMessage, whatsappUrl } from '../../lib/vkycShare';
import { apiService } from '../../services/api';

type Props = { mobile: string; borrowerName: string; link: string; compact?: boolean; fileId?: string };

/**
 * Send the VKYC link to the customer. First choice: "Text via Seven" (backend → wa_send_text tool,
 * from Seven's WhatsApp number). Fallbacks that need no API: WhatsApp click-to-chat, SMS composer, copy.
 */
export const VkycShareButtons: React.FC<Props> = ({ mobile, borrowerName, link, compact = false, fileId }) => {
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<'idle' | 'sent' | 'failed' | 'off'>('idle');
  const [sendError, setSendError] = useState('');
  if (!link) return null;
  const text = vkycMessage(borrowerName, link);
  const sendViaSeven = async () => {
    if (!fileId) return;
    setSending(true); setSendError('');
    try {
      const r = await apiService.sendVkycLink(fileId);
      if (r.success && r.data?.sent) setSent('sent');
      else if (r.success && r.data?.reason === 'whatsapp_off') setSent('off');
      else { setSent('failed'); setSendError(r.error || r.data?.error || 'Could not send.'); }
    } catch (e) {
      setSent('failed'); setSendError(e instanceof Error ? e.message : 'Could not send.');
    } finally {
      setSending(false);
    }
  };
  const cls = compact
    ? 'inline-flex items-center gap-1 rounded-[10px] border border-dealer-border px-2.5 py-1.5 text-xs font-semibold text-dealer-navy'
    : 'inline-flex items-center gap-2 rounded-[12px] border border-dealer-navy px-3 py-2 text-sm font-semibold text-dealer-navy';
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* ignore */ }
  };
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="vkyc-share">
      {fileId && sent !== 'off' ? (
        sent === 'sent' ? (
          <span className={`${cls} border-dealer-success text-dealer-success`} data-testid="vkyc-share-sent"><Check className="h-4 w-4" aria-hidden /> Texted from Seven</span>
        ) : (
          <button type="button" className={`${cls} bg-dealer-navy text-white border-dealer-navy`} onClick={sendViaSeven} disabled={sending} data-testid="vkyc-share-seven">
            {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Send className="h-4 w-4" aria-hidden />} {sending ? 'Sending…' : sent === 'failed' ? 'Retry text from Seven' : 'Text from Seven'}
          </button>
        )
      ) : null}
      {sendError ? <span className="text-xs text-dealer-error">{sendError}</span> : null}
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
