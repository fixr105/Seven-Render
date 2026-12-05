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

export default router;
