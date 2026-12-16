import {
  warmupZohoMailReader,
  listZohoUsers,
  getZohoInbox,
  getZohoMessage,
} from '../../zohoMailClient.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stripHtml(html = '') {
  return String(html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract ADP verification / one-time passcode from email body.
 */
export function extractAdpOtpCode(rawHtml = '', rawText = '') {
  const combined = `${stripHtml(rawHtml)} ${String(rawText || '').replace(/\s+/g, ' ').trim()}`.trim();
  if (!combined) return null;

  const patterns = [
    /(?:verification\s*code|one[- ]?time\s*(?:passcode|password|code)|security\s*code|passcode)\s*(?:is|:)?\s*[:#-]?\s*(\d{4,8})\b/i,
    /\benter\s*(?:the\s*)?(?:code|passcode)\s*[:#-]?\s*(\d{4,8})\b/i,
    /\b(\d{6})\b/,
  ];
  for (const re of patterns) {
    const m = combined.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

/**
 * Poll Zoho Mail Reader for an ADP verification OTP sent to `email`.
 */
export async function pollAdpZohoOtp({
  email,
  triggerTime = Date.now(),
  timeoutMs = 60000,
  pollIntervalMs = 2000,
  excludeCodes = [],
} = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return { found: false, reason: 'missing_email' };

  warmupZohoMailReader();
  const cutoff = Number(triggerTime) - 10000;
  const used = new Set((excludeCodes || []).map(String));
  console.log(`   📧 [ADP Zoho OTP] Checking Zoho mailbox for ${cleanEmail}...`);

  const users = await listZohoUsers().catch(() => null);
  if (Array.isArray(users) && users.length > 0) {
    const u = users.find((x) => x.email?.toLowerCase() === cleanEmail);
    if (!u || u.connected === false || u.status === 'not_connected' || u.status === 'disconnected') {
      console.log(`   ⚠️ [ADP Zoho OTP] Mailbox ${cleanEmail} is not connected in Zoho Mail Reader.`);
      return { found: false, reason: 'mailbox_not_connected' };
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const inbox = await getZohoInbox(cleanEmail, { limit: 15, start: 1, silent: true });
      const messages = inbox?.messages || [];
      for (const msg of messages) {
        const received = Number(msg.receivedTime) || 0;
        if (received && received < cutoff) continue;

        const meta = `${msg.from || ''} ${msg.subject || ''}`.toLowerCase();
        if (!/adp|workforcenow|verification|passcode|one[- ]?time|security\s*code/i.test(meta)) continue;

        const full = await getZohoMessage(cleanEmail, {
          accountId: inbox.accountId,
          folderId: msg.folderId,
          messageId: msg.messageId,
        });
        const m = full?.message || full || {};
        const code = extractAdpOtpCode(m.htmlContent || m.html || m.content || '', m.textContent || m.text || m.summary || '');
        if (code && !used.has(String(code))) {
          console.log(`   ✅ [ADP Zoho OTP] Extracted code ${code} from "${msg.subject || 'ADP email'}"`);
          return { found: true, code, subject: msg.subject || '', from: msg.from || '' };
        }
      }
    } catch {}
    await sleep(pollIntervalMs);
  }

  return { found: false, reason: 'timeout' };
}
