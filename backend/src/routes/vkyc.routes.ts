/**
 * Video KYC loop glue.
 * POST /api/vkyc/requested — dealer asked for a VKYC link → notify the assigned KAM (bell + dashboard).
 * The VKYC Links row itself is written by the app through airtable_write; this is only the nudge.
 */

import { Router, type Request, type Response } from 'express';
import { authenticate } from '../auth/auth.middleware.js';
import { defaultLogger } from '../utils/logger.js';
import { n8nClient } from '../services/airtable/n8nClient.js';
import { notificationService } from '../services/notifications/notification.service.js';
import { resolveKamNotificationEmail } from '../utils/kamNotificationEmail.js';
import { airtableGet, airtableWrite, formulaString, postJson } from '../services/airtable/genericWebhooks.js';

const router = Router();
router.use(authenticate);

router.post('/requested', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const fileId = String(b.file_id ?? '').trim();
  const borrowerName = String(b.borrower_name ?? '').trim();
  const mobile = String(b.mobile ?? '').replace(/\D/g, '').slice(-10);
  if (!fileId) { res.status(400).json({ ok: false, error: 'file_id is required' }); return; }
  const user = (req as Request & { user?: { email?: string; clientId?: string | null } }).user;

  try {
    // Find the file's dealer → their KAM.
    const apps = await n8nClient.fetchTable('Loan Applications');
    const app = (apps as Array<Record<string, unknown>>).find((a) => String(a['File ID'] ?? '').trim().toLowerCase() === fileId.toLowerCase());
    const clientId = String(app?.Client ?? user?.clientId ?? '').trim();
    let kamEmail = '';
    if (clientId) {
      const clients = await n8nClient.fetchTable('Clients');
      const client = (clients as Array<Record<string, unknown>>).find((c) => String(c['Client ID'] ?? '').trim() === clientId || String(c.id ?? '') === clientId);
      const assignedKam = String(client?.['Assigned KAM'] ?? '').trim();
      if (assignedKam) {
        const kamUsers = await n8nClient.fetchTable('KAM Users');
        kamEmail = resolveKamNotificationEmail(kamUsers as Array<Record<string, unknown>>, assignedKam);
      }
    }
    await notificationService.createNotification({
      recipientUser: kamEmail,
      recipientRole: 'kam',
      relatedFile: fileId,
      relatedClient: clientId,
      notificationType: 'status_change',
      title: 'Video KYC link needed',
      message: `${borrowerName || 'Borrower'} (${mobile ? `…${mobile.slice(-4)}` : 'no mobile'}) on file ${fileId} is waiting for a Video KYC link. Open the VKYC desk, paste the link, send it.`,
      channel: 'both',
      actionLink: '/vkyc-desk',
    });
    res.json({ ok: true, notified: Boolean(kamEmail) });
  } catch (err) {
    defaultLogger.warn('vkyc.requested.notify_failed', { fileId, error: (err as Error).message });
    res.json({ ok: true, notified: false });
  }
});

/**
 * POST /api/vkyc/send-link { file_id }
 * Texts the saved VKYC link to the customer on WhatsApp through the wa_send_text tool
 * (Config wa_send_text_url). Writes the outcome to the VKYC Links row's remarks.
 * 200 { ok:true, sent:true } | 200 { ok:true, sent:false, reason } (tool off / no link) | 502 { ok:false, error }
 */
router.post('/send-link', async (req: Request, res: Response) => {
  const fileId = String((req.body ?? {}).file_id ?? '').trim();
  if (!fileId) { res.status(400).json({ ok: false, error: 'file_id is required' }); return; }
  try {
    const cfgRows = await airtableGet('Config', "{key}='wa_send_text_url'", 1);
    const toolUrl = String(cfgRows[0]?.value ?? '').trim();
    if (!toolUrl) { res.json({ ok: true, sent: false, reason: 'whatsapp_off' }); return; }

    const rows = await airtableGet('VKYC Links', `{file_id}=${formulaString(fileId)}`, 5);
    const row = rows.sort((a, b) => Date.parse(String(b.requested_at ?? '')) - Date.parse(String(a.requested_at ?? '')))[0];
    const link = String(row?.link ?? '').trim();
    const mobile = String(row?.mobile ?? '').replace(/\D/g, '').slice(-10);
    if (!row?.id || !/^https:\/\//.test(link) || !/^[6-9]\d{9}$/.test(mobile)) {
      res.json({ ok: true, sent: false, reason: !link ? 'no_link' : 'bad_mobile' }); return;
    }
    const first = String(row.borrower_name ?? '').trim().split(/\s+/)[0] || 'there';
    const text = `Hi ${first}, please complete your *Video KYC* for your Seven Fincorp loan here: ${link}\n\nKeep your Aadhaar and PAN handy. It takes about 5 minutes.`;

    const out = await postJson<{ ok?: boolean; sent?: boolean; error?: string; message_id?: string | null }>(toolUrl, { mobile, text, ref: fileId }, 30_000);
    const stamp = new Date().toISOString();
    const prev = String(row.remarks ?? '').trim();
    if (out.ok && out.sent) {
      await airtableWrite('VKYC Links', { remarks: [prev, `WhatsApp sent ${stamp}`].filter(Boolean).join(' · ') }, String(row.id));
      res.json({ ok: true, sent: true, message_id: out.message_id ?? null });
      return;
    }
    await airtableWrite('VKYC Links', { remarks: [prev, `WhatsApp FAILED ${stamp}: ${out.error ?? 'unknown'}`].filter(Boolean).join(' · ') }, String(row.id));
    res.status(502).json({ ok: false, error: out.error || 'WhatsApp send failed.' });
  } catch (err) {
    defaultLogger.warn('vkyc.send_link.failed', { fileId, error: (err as Error).message });
    res.status(502).json({ ok: false, error: 'Could not reach the WhatsApp tool.' });
  }
});

export default router;
