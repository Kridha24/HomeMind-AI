import { Request, Response } from 'express';
import { emailService } from '../services/emailService';
import { prisma } from '../repositories/db';

interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    email?: string;
    role?: string;
    householdId?: string;
  };
}

const ALLOWED_TYPES = new Set(['SUGGESTION', 'COMPLAINT', 'FEEDBACK', 'CUSTOM_WORK']);
const ALLOWED_PRIORITIES = new Set(['LOW', 'MEDIUM', 'HIGH']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderNewlines(input: string): string {
  return String(input).replace(/[\r\n]+/g, ' ').trim();
}

export const submitFeedback = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { type, subject, message, priority, userContactEmail } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Message / feedback content is required.' });
    }

    const trimmedMessage = message.trim();
    if (trimmedMessage.length > 4000) {
      return res.status(400).json({ error: 'Message must be 4000 characters or fewer.' });
    }

    const userId = req.user?.userId;
    const householdId = req.user?.householdId;

    const [userDetails, householdDetails] = await Promise.all([
      userId
        ? prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, name: true, email: true, phoneNumber: true, role: true },
          })
        : Promise.resolve(null),
      householdId
        ? prisma.household.findUnique({
            where: { id: householdId },
            select: { id: true, name: true, inviteCode: true },
          })
        : Promise.resolve(null),
    ]);

    const senderName = stripHeaderNewlines(userDetails?.name || 'HomeMind User').slice(0, 120);
    const candidateEmail =
      typeof userContactEmail === 'string' && EMAIL_REGEX.test(userContactEmail.trim())
        ? userContactEmail.trim()
        : userDetails?.email || req.user?.email || '';
    const senderEmail = candidateEmail && EMAIL_REGEX.test(candidateEmail) ? candidateEmail : 'No email provided';
    const senderPhone = userDetails?.phoneNumber || 'Not provided';
    const householdName = householdDetails?.name || 'Unknown Household';

    const categoryType = typeof type === 'string' && ALLOWED_TYPES.has(type.toUpperCase())
      ? type.toUpperCase()
      : 'FEEDBACK';
    const priorityLevel = typeof priority === 'string' && ALLOWED_PRIORITIES.has(priority.toUpperCase())
      ? priority.toUpperCase()
      : 'MEDIUM';
    const cleanSubject = stripHeaderNewlines(
      typeof subject === 'string' && subject.trim()
        ? subject.trim()
        : `${categoryType}: New submission from ${senderName}`
    ).slice(0, 180);

    const adminEmail = process.env.SUPPORT_ADMIN_EMAIL || process.env.SMTP_USER || 'mihirshekhar887@gmail.com';

    // Escape ALL user-controlled values before HTML interpolation to prevent HTML/phishing injection
    const safeName = escapeHtml(senderName);
    const safeEmail = escapeHtml(senderEmail);
    const safePhone = escapeHtml(senderPhone);
    const safeHousehold = escapeHtml(`${householdName} (${householdDetails?.inviteCode || 'N/A'})`);
    const safeRole = escapeHtml(userDetails?.role || 'MEMBER');
    const safeSubject = escapeHtml(cleanSubject);
    const safeMessage = escapeHtml(trimmedMessage);

    const htmlContent = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; margin: 0; }
    .card { max-width: 600px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 16px; overflow: hidden; }
    .header { background: linear-gradient(135deg, #2563eb, #7c3aed); padding: 24px; text-align: center; }
    .header h1 { margin: 0; font-size: 22px; color: #fff; }
    .content { padding: 24px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: bold; text-transform: uppercase; margin-right: 8px; }
    .badge-type { background: #3b82f6; color: #fff; }
    .badge-priority { background: #f59e0b; color: #000; }
    .info-table { width: 100%; border-collapse: collapse; margin-top: 16px; margin-bottom: 20px; }
    .info-table td { padding: 8px 12px; border-bottom: 1px solid #334155; font-size: 13px; }
    .info-table td:first-child { color: #94a3b8; width: 35%; font-weight: 500; }
    .message-box { background: #0f172a; border-left: 4px solid #3b82f6; padding: 16px; border-radius: 8px; font-size: 14px; line-height: 1.6; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; }
    .footer { padding: 16px; text-align: center; font-size: 11px; color: #64748b; border-top: 1px solid #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <h1>HomeMind AI &bull; User Feedback &amp; Support</h1>
      <p style="margin: 4px 0 0; color: #e0e7ff; font-size: 13px;">New message received from in-app contact center</p>
    </div>
    <div class="content">
      <div style="margin-bottom: 16px;">
        <span class="badge badge-type">${categoryType}</span>
        <span class="badge badge-priority">Priority: ${priorityLevel}</span>
      </div>

      <table class="info-table">
        <tr><td>User Name</td><td><strong>${safeName}</strong></td></tr>
        <tr><td>Reply Email</td><td>${senderEmail !== 'No email provided' ? `<a href="mailto:${safeEmail}" style="color: #60a5fa;">${safeEmail}</a>` : safeEmail}</td></tr>
        <tr><td>Phone</td><td>${safePhone}</td></tr>
        <tr><td>Household</td><td>${safeHousehold}</td></tr>
        <tr><td>User Role</td><td>${safeRole}</td></tr>
        <tr><td>Subject</td><td><strong>${safeSubject}</strong></td></tr>
      </table>

      <div style="margin-top: 10px; margin-bottom: 6px; font-size: 12px; text-transform: uppercase; color: #94a3b8; font-weight: bold; letter-spacing: 0.5px;">Message Details:</div>
      <div class="message-box">${safeMessage}</div>
    </div>
    <div class="footer">
      Delivered directly via HomeMind AI In-App Feedback System &bull; Server Time: ${new Date().toISOString()}
    </div>
  </div>
</body>
</html>
    `;

    const emailResult = await emailService.sendFeedbackEmail({
      to: adminEmail,
      replyTo: senderEmail !== 'No email provided' ? senderEmail : undefined,
      subject: `[HomeMind ${categoryType}] ${cleanSubject}`,
      text: `From: ${senderName} (${senderEmail}, ${senderPhone})\nHousehold: ${householdName}\nType: ${categoryType}\nPriority: ${priorityLevel}\nSubject: ${cleanSubject}\n\nMessage:\n${trimmedMessage}`,
      html: htmlContent,
    });

    if (householdId) {
      await prisma.auditLog.create({
        data: {
          householdId,
          action: 'CREATE',
          entity: 'Feedback',
          performedBy: userId || 'ANONYMOUS',
          details: JSON.stringify({
            type: categoryType,
            priority: priorityLevel,
            subject: cleanSubject,
            senderEmail,
            senderName,
            emailSent: emailResult.success,
            snippet: trimmedMessage.substring(0, 150),
          }),
        },
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Aapka feedback / message successfully send ho gaya hai! We will reach out shortly.',
      deliveredViaEmail: emailResult.success,
    });
  } catch (error: any) {
    console.error('[Feedback Controller Error]:', error?.message || error);
    return res.status(500).json({ error: 'Unable to send feedback right now. Please try again.' });
  }
};
