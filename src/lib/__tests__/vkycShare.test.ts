import { describe, it, expect } from 'vitest';
import { cleanIndianMobile, smsUrl, vkycMessage, whatsappUrl } from '../vkycShare';

describe('vkyc share links', () => {
  it('normalises mobiles and builds pre-filled WhatsApp / SMS links', () => {
    expect(cleanIndianMobile('+91 98765 43210')).toBe('9876543210');
    const msg = vkycMessage('Asha Devi Rao', 'https://meet.example/x');
    expect(msg).toMatch(/^Hi Asha,/); expect(msg).toContain('https://meet.example/x');
    expect(whatsappUrl('9876543210', msg)).toMatch(/^https:\/\/wa\.me\/919876543210\?text=Hi%20Asha/);
    expect(smsUrl('9876543210', msg)).toMatch(/^sms:\+919876543210\?body=Hi%20Asha/);
  });
});
