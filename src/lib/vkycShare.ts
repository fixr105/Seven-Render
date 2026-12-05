/**
 * Getting the VKYC link to the customer without an SMS API:
 * WhatsApp click-to-chat and the phone's SMS composer, both pre-filled. Works from any phone/desktop.
 */

export function cleanIndianMobile(mobile: string): string {
  const d = String(mobile ?? '').replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

export function vkycMessage(borrowerName: string, link: string): string {
  const name = String(borrowerName ?? '').trim().split(/\s+/)[0] || 'there';
  return `Hi ${name}, please complete your Video KYC for your Seven Fincorp loan here: ${link} — keep your Aadhaar/PAN handy. It takes about 5 minutes.`;
}

export function whatsappUrl(mobile: string, text: string): string {
  const m = cleanIndianMobile(mobile);
  return `https://wa.me/${m ? `91${m}` : ''}?text=${encodeURIComponent(text)}`;
}

export function smsUrl(mobile: string, text: string): string {
  const m = cleanIndianMobile(mobile);
  // `?body=` is the cross-platform form; iOS also accepts `&body=` but `?` works on both.
  return `sms:${m ? `+91${m}` : ''}?body=${encodeURIComponent(text)}`;
}
