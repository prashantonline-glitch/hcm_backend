// ============================================================
// HR Controller
// ============================================================
// Handles: Job Posts, Applications, Candidates, Interview Pipeline,
//          Onboarding, Employee Management

const prisma = require('../config/prisma');
const { z } = require('zod');
const PDFDocument = require('pdfkit');
const { sendEmail, getEmailClientUrl } = require('../utils/emailService');
const { isWorkflowEnabled, processApproval } = require('../services/approval.service');
const { handleBase64Field } = require('../services/cloudUploadService');
const { scheduleOrExecuteTermination, processScheduledTerminations } = require('../services/terminationService');

const isDeliverableEmail = (email) => Boolean(email && typeof email === 'string' && email.includes('@') && !email.endsWith('.local'));

/**
 * Generates an Offer Letter PDF buffer using pdfkit.
 */
const generateOfferLetterPdfBuffer = (offer, orgName = 'HCM Cloud') => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 45, size: 'A4' });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageW = doc.page.width;
      const contentW = pageW - 90;
      const issueDate = offer.sentDate || new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const candidateName = offer.candidate || 'Candidate';
      const roleTitle = offer.role || 'Team Member';
      const joiningDate = offer.joiningDate || 'To be confirmed';
      const numericCtc = Number(String(offer.salary || '').replace(/[^0-9.]/g, ''));
      const formattedCtc = Number.isFinite(numericCtc) && numericCtc > 0
        ? `$${numericCtc.toLocaleString()}`
        : (offer.salary || 'As discussed');

      // Top accent bar
      doc.rect(0, 0, pageW, 8).fill('#4f46e5');

      // Letterhead
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#0f172a').text(orgName, 45, 28);
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#4f46e5').text('OFFICIAL OFFER OF EMPLOYMENT', 45, 53, { characterSpacing: 1.2 });

      doc.font('Helvetica').fontSize(9.5).fillColor('#64748b').text(`Date: ${issueDate}`, 45, 32, { width: contentW, align: 'right' });
      doc.text(`Ref: OFF-${String(offer.id || 'NEW').slice(0, 8).toUpperCase()}`, 45, 46, { width: contentW, align: 'right' });

      doc.moveTo(45, 74).lineTo(pageW - 45, 74).lineWidth(1).strokeColor('#e2e8f0').stroke();

      // Subject banner
      doc.roundedRect(45, 88, contentW, 28, 6).fill('#f8fafc');
      doc.rect(45, 88, 4, 28).fill('#4f46e5');
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0f172a').text(
        `EMPLOYMENT OFFER: ${String(roleTitle).toUpperCase()}`,
        58,
        97
      );

      // Greeting & intro
      let y = 132;
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text(`Dear ${candidateName},`, 45, y);
      y += 20;

      const rawLetter = String(offer.letterContent || '').trim();
      const isAutoPlainText = !rawLetter || rawLetter.includes('Annual CTC Compensation Breakup') || rawLetter.startsWith(`Dear ${candidateName}`);

      if (!isAutoPlainText && rawLetter) {
        const cleaned = rawLetter.replace(new RegExp(`^Dear\\s+${candidateName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},?\\s*`, 'i'), '');
        doc.font('Helvetica').fontSize(10).fillColor('#334155').text(cleaned, 45, y, { width: contentW, lineGap: 4 });
        y = doc.y + 16;
      } else {
        doc.font('Helvetica').fontSize(10).fillColor('#334155').text(
          `We are delighted to extend this formal offer of employment for the position of ${roleTitle} at ${orgName}. Your skills, experience, and enthusiasm stood out during our selection process, and we are excited to welcome you to our team.`,
          45,
          y,
          { width: contentW, lineGap: 4 }
        );
        y = doc.y + 14;

        // Position & Compensation Summary Card
        doc.roundedRect(45, y, contentW, 64, 6).fillAndStroke('#f8fafc', '#e2e8f0');
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#4f46e5').text('POSITION & JOINING SUMMARY', 58, y + 10, { characterSpacing: 0.8 });

        const col2X = 45 + contentW / 2;
        doc.font('Helvetica').fontSize(8.5).fillColor('#64748b').text('Position / Role', 58, y + 26);
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text(roleTitle, 58, y + 38);

        doc.font('Helvetica').fontSize(8.5).fillColor('#64748b').text('Annual Compensation (CTC)', col2X, y + 26);
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text(formattedCtc, col2X, y + 38);

        y += 74;
        doc.roundedRect(45, y, contentW, 38, 6).fillAndStroke('#ffffff', '#e2e8f0');
        doc.font('Helvetica').fontSize(8.5).fillColor('#64748b').text('Expected Joining Date', 58, y + 8);
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text(joiningDate, 58, y + 20);
        doc.font('Helvetica').fontSize(8.5).fillColor('#64748b').text('Employment Type', col2X, y + 8);
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text('Full-Time', col2X, y + 20);

        y += 54;

        // CTC Breakup Table
        if (Number.isFinite(numericCtc) && numericCtc > 0) {
          const basic = Math.round(numericCtc * 0.5);
          const hra = Math.round(numericCtc * 0.2);
          const special = Math.round(numericCtc * 0.18);
          const pf = Math.max(0, numericCtc - basic - hra - special);

          const rows = [
            ['Basic Salary (50%)', `$${Math.round(basic / 12).toLocaleString()}`, `$${basic.toLocaleString()}`],
            ['House Rent Allowance (20%)', `$${Math.round(hra / 12).toLocaleString()}`, `$${hra.toLocaleString()}`],
            ['Special Allowance (18%)', `$${Math.round(special / 12).toLocaleString()}`, `$${special.toLocaleString()}`],
            ['Employer PF & Retirals (12%)', `$${Math.round(pf / 12).toLocaleString()}`, `$${pf.toLocaleString()}`],
          ];

          doc.font('Helvetica-Bold').fontSize(9).fillColor('#0f172a').text('COMPENSATION BREAKUP', 45, y, { characterSpacing: 0.6 });
          y += 14;

          // Table header
          doc.rect(45, y, contentW, 22).fill('#f1f5f9');
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#475569');
          doc.text('COMPONENT', 56, y + 7);
          doc.text('MONTHLY', 320, y + 7, { width: 90, align: 'right' });
          doc.text('ANNUAL', 425, y + 7, { width: 105, align: 'right' });
          y += 22;

          rows.forEach(([label, monthly, annual]) => {
            doc.rect(45, y, contentW, 22).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
            doc.font('Helvetica').fontSize(9.5).fillColor('#334155').text(label, 56, y + 6);
            doc.text(monthly, 320, y + 6, { width: 90, align: 'right' });
            doc.font('Helvetica-Bold').text(annual, 425, y + 6, { width: 105, align: 'right' });
            y += 22;
          });

          // Total row
          doc.rect(45, y, contentW, 24).fill('#eef2ff');
          doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#3730a3');
          doc.text('Total Cost to Company (CTC)', 56, y + 7);
          doc.text(`$${Math.round(numericCtc / 12).toLocaleString()}`, 320, y + 7, { width: 90, align: 'right' });
          doc.text(`$${numericCtc.toLocaleString()}`, 425, y + 7, { width: 105, align: 'right' });
          y += 38;
        }

        // Terms & Conditions
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#0f172a').text('KEY TERMS & NEXT STEPS', 45, y, { characterSpacing: 0.6 });
        y += 14;
        doc.font('Helvetica').fontSize(9).fillColor('#475569');
        doc.text('• This offer is contingent upon successful completion of pre-employment background and document verification.', 45, y, { width: contentW, lineGap: 3 });
        y = doc.y + 4;
        doc.text('• Please review and digitally accept this offer via the Candidate Portal to initiate your onboarding.', 45, y, { width: contentW, lineGap: 3 });
        y = doc.y + 22;
      }

      // Signatory & Acceptance Footer
      const sigY = Math.max(y, 670);
      doc.moveTo(45, sigY).lineTo(pageW - 45, sigY).lineWidth(0.75).strokeColor('#e2e8f0').stroke();

      doc.font('Helvetica').fontSize(9).fillColor('#64748b').text('Authorized Signatory', 45, sigY + 14);
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text(`HR Team — ${orgName}`, 45, sigY + 28);
      doc.font('Helvetica').fontSize(8.5).fillColor('#4f46e5').text('Digitally Issued via HCM Cloud', 45, sigY + 42);

      const rightX = 45 + contentW - 190;
      doc.font('Helvetica').fontSize(9).fillColor('#64748b').text('Candidate Acceptance', rightX, sigY + 14);
      doc.moveTo(rightX, sigY + 42).lineTo(pageW - 45, sigY + 42).lineWidth(0.75).strokeColor('#cbd5e1').stroke();
      doc.font('Helvetica').fontSize(8.5).fillColor('#64748b').text(`${candidateName}  •  Date`, rightX, sigY + 46);

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

/**
 * Resolves candidate email and dispatches the Offer Letter email with PDF attachment.
 */
const dispatchOfferEmail = async (offer, resolvedAppId, orgId = null) => {
  try {
    let candidateUserId = null;
    let candidateEmail = null;
    let candidateName = offer.candidate || 'Candidate';
    let orgName = 'HCM Cloud';
    let resolvedOrgId = orgId;

    if (resolvedAppId) {
      const app = await prisma.jobApplication.findUnique({
        where: { id: resolvedAppId },
        include: {
          candidate: { include: { user: { select: { id: true, email: true, organizationId: true } } } },
          jobPost: { include: { organization: { select: { id: true, name: true } } } },
        },
      });
      candidateUserId = app?.candidate?.user?.id || null;
      candidateEmail = app?.candidate?.user?.email || null;
      candidateName = app?.candidate?.fullName || candidateName;
      orgName = app?.jobPost?.organization?.name || orgName;
      resolvedOrgId = resolvedOrgId || app?.jobPost?.organization?.id || app?.candidate?.user?.organizationId || null;
    }

    if (!candidateEmail && offer.candidate) {
      const cand = await prisma.candidateProfile.findFirst({
        where: {
          OR: [
            { fullName: { contains: offer.candidate } },
            { user: { email: { contains: offer.candidate } } },
          ],
        },
        include: { user: { select: { id: true, email: true, organizationId: true } } },
      });
      candidateUserId = cand?.user?.id || candidateUserId;
      candidateEmail = cand?.user?.email || (offer.candidate.includes('@') ? offer.candidate : null);
      candidateName = cand?.fullName || candidateName;
      resolvedOrgId = resolvedOrgId || cand?.user?.organizationId || null;
    }

    if (resolvedOrgId && orgName === 'HCM Cloud') {
      const org = await prisma.organization.findUnique({ where: { id: resolvedOrgId }, select: { name: true } });
      if (org?.name) orgName = org.name;
    }

    if (!isDeliverableEmail(candidateEmail)) {
      console.warn(`[OfferEmail] Skipped: no valid deliverable email for "${candidateName}"`);
      return { success: false, skipped: true };
    }

    const clientBase = getEmailClientUrl();
    const portalUrl = `${clientBase}/candidate/offers`;
    let setupPasswordUrl = null;
    if (candidateUserId) {
      const jwtHelper = require('../utils/jwtHelper');
      const setupToken = jwtHelper.signToken({
        userId: candidateUserId,
        email: candidateEmail,
        organizationId: resolvedOrgId,
        organizationName: orgName,
        purpose: 'invitation'
      });
      setupPasswordUrl = `${clientBase}/setup-password?token=${encodeURIComponent(setupToken)}`;
    }

    const pdfBuffer = await generateOfferLetterPdfBuffer(offer, orgName);
    const safeName = String(candidateName).replace(/[^a-zA-Z0-9_-]/g, '_') || 'Candidate';

    return await sendEmail({
      to: candidateEmail,
      subject: `Offer Letter: ${offer.role || 'Position'} at ${orgName}`,
      text: `Dear ${candidateName},\n\nCongratulations! We are pleased to offer you the position of ${offer.role} at ${orgName}.\n\nCompensation: ${offer.salary || 'As discussed'}\nJoining Date: ${offer.joiningDate || 'TBD'}\nLogin Email: ${candidateEmail}\n\n${setupPasswordUrl ? `First-time login? Set your password here: ${setupPasswordUrl}\n\n` : ''}Review & accept your offer on the Candidate Portal: ${portalUrl}\n\nBest regards,\nHR Team`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; line-height: 1.6;">
          <h2 style="color: #4f46e5;">Congratulations, ${candidateName}!</h2>
          <p>We are pleased to extend an offer of employment for the role of <strong>${offer.role}</strong> at <strong>${orgName}</strong>.</p>
          <ul>
            <li><strong>Compensation:</strong> ${offer.salary || 'As discussed'}</li>
            <li><strong>Expected Joining Date:</strong> ${offer.joiningDate || 'To be confirmed'}</li>
            <li><strong>Portal Login Email:</strong> ${candidateEmail}</li>
          </ul>
          <p>Your official Offer Letter PDF is attached to this email.</p>
          <div style="margin: 22px 0; display: flex; gap: 12px; flex-wrap: wrap;">
            ${setupPasswordUrl ? `<a href="${setupPasswordUrl}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;margin-right:10px;">Set Password &amp; Login</a>` : ''}
            <a href="${portalUrl}" style="display:inline-block;padding:10px 18px;background:${setupPasswordUrl ? '#0f172a' : '#4f46e5'};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Review &amp; Accept Offer</a>
          </div>
          ${setupPasswordUrl ? `<p style="font-size:12px;color:#64748b;">Set password link: ${setupPasswordUrl}</p>` : ''}
          <p style="font-size:12px;color:#64748b;">Candidate Portal: ${portalUrl}</p>
        </div>
      `,
      attachments: [{ filename: `Offer_Letter_${safeName}.pdf`, content: pdfBuffer }],
    });
  } catch (err) {
    console.error('[OfferEmail] Failed to send offer letter email:', err.message);
    return { success: false, error: err.message };
  }
};

/**
 * Dispatches interview invite/reschedule emails to both candidate and interviewer.
 */
const dispatchInterviewEmails = async (interview, { fallbackCandidate = '', fallbackRole = '', isReschedule = false } = {}) => {
  const candidateEmail = interview.application?.candidate?.user?.email;
  const candidateName = interview.application?.candidate?.fullName || fallbackCandidate || 'Candidate';
  const jobTitle = interview.application?.jobPost?.title || fallbackRole || 'Open Position';
  const formattedDateTime = new Date(interview.dateTime).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short'
  });
  const portalInterviewsUrl = `${getEmailClientUrl()}/candidate/interviews`;
  const heading = isReschedule ? 'Interview Updated / Rescheduled' : 'Interview Confirmation';
  const subjectPrefix = isReschedule ? 'Interview Rescheduled' : 'Interview Scheduled';

  if (isDeliverableEmail(candidateEmail)) {
    await sendEmail({
      to: candidateEmail,
      subject: `${subjectPrefix}: ${jobTitle} — ${interview.round}`,
      text: `Hi ${candidateName},\n\nYour ${interview.round} (${interview.type}) for ${jobTitle} has been ${isReschedule ? 'updated' : 'scheduled'}.\n\nDate & Time: ${formattedDateTime}\nInterviewer: ${interview.interviewer?.fullName || 'Hiring Team'}\n${interview.meetingLink ? `Meeting Link: ${interview.meetingLink}\n` : ''}\nView details on your portal: ${portalInterviewsUrl}\n\nBest regards,\nHR Team`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; line-height: 1.6;">
          <h2 style="color: #4f46e5;">${heading}</h2>
          <p>Hi <strong>${candidateName}</strong>,</p>
          <p>Your interview for <strong>${jobTitle}</strong> has been ${isReschedule ? 'updated' : 'scheduled'}:</p>
          <ul>
            <li><strong>Round:</strong> ${interview.round} (${interview.type})</li>
            <li><strong>Date &amp; Time:</strong> ${formattedDateTime}</li>
            <li><strong>Interviewer:</strong> ${interview.interviewer?.fullName || 'Hiring Team'}</li>
            ${interview.meetingLink ? `<li><strong>Meeting Link:</strong> <a href="${interview.meetingLink}">${interview.meetingLink}</a></li>` : ''}
          </ul>
          <p><a href="${portalInterviewsUrl}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">View Interview Details</a></p>
        </div>
      `,
    });
  }

  const interviewerEmail = interview.interviewer?.user?.email;
  if (isDeliverableEmail(interviewerEmail)) {
    await sendEmail({
      to: interviewerEmail,
      subject: `${isReschedule ? 'Interview Rescheduled' : 'Interview Assignment'}: ${candidateName} (${jobTitle})`,
      text: `Hi ${interview.interviewer?.fullName || 'Interviewer'},\n\nInterview details for ${candidateName} (${jobTitle}) have been ${isReschedule ? 'updated' : 'assigned to you'}.\n\nRound: ${interview.round} (${interview.type})\nDate & Time: ${formattedDateTime}\n${interview.meetingLink ? `Meeting Link: ${interview.meetingLink}\n` : ''}\nBest regards,\nHR Team`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; line-height: 1.6;">
          <h2 style="color: #4f46e5;">${isReschedule ? 'Interview Rescheduled' : 'Interview Assignment'}</h2>
          <p>Hi <strong>${interview.interviewer?.fullName || 'Interviewer'}</strong>,</p>
          <p>Interview details for <strong>${candidateName}</strong>:</p>
          <ul>
            <li><strong>Candidate:</strong> ${candidateName}</li>
            <li><strong>Role:</strong> ${jobTitle}</li>
            <li><strong>Round:</strong> ${interview.round} (${interview.type})</li>
            <li><strong>Date &amp; Time:</strong> ${formattedDateTime}</li>
            ${interview.meetingLink ? `<li><strong>Meeting Link:</strong> <a href="${interview.meetingLink}">${interview.meetingLink}</a></li>` : ''}
          </ul>
        </div>
      `,
    });
  }
};

const buildOnboardingPacketEmail = ({ name, role, department, joiningDate, orgName = 'HCM Cloud', setupPasswordUrl = null }) => {
  const clientUrl = getEmailClientUrl();
  const portalUrl = `${clientUrl}/login`;
  const preOnboardingUrl = `${clientUrl}/candidate/onboarding`;
  return {
    subject: `Welcome & Pre-Onboarding Packet: ${role || 'New Hire'} at ${orgName}`,
    text: `Hi ${name},\n\nWelcome to ${orgName} as ${role || 'a team member'}! Your pre-onboarding & compliance packet is ready.\n\n${setupPasswordUrl ? `Step 1 — Set your portal password: ${setupPasswordUrl}\n\n` : ''}Step 2 — Log in (${portalUrl}) and complete your Pre-Onboarding & Compliance forms (${preOnboardingUrl}):\n1. Upload Identification Documents (Government ID, Educational Certificates, Voided Check)\n2. Complete Form I-9 (Section 1) & Form W-4\n3. Submit Direct Deposit & Policy Acknowledgments\n4. Complete Background & Reference Check Consent\n\nExpected Joining Date: ${joiningDate || 'TBD'}\nDepartment: ${department || 'General'}\n\nBest regards,\nHR Team`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; line-height: 1.6;">
        <h2 style="color: #4f46e5;">Welcome to ${orgName}, ${name}!</h2>
        <p>We are excited to have you join us as <strong>${role || 'Team Member'}</strong>${department ? ` in <strong>${department}</strong>` : ''}.</p>
        <p><strong>Expected Joining Date:</strong> ${joiningDate || 'To be confirmed'}</p>
        <p>Your <strong>Pre-Onboarding &amp; Compliance Packet</strong> is ready. Please complete these steps before Day 1:</p>
        <ul>
          <li>Upload Identification Documents (Government ID, Educational Proof, Voided Check)</li>
          <li>Fill <strong>Form I-9 (Section 1)</strong> &amp; <strong>Form W-4</strong></li>
          <li>Submit <strong>Direct Deposit</strong> &amp; Policy Acknowledgments</li>
          <li>Complete <strong>Background &amp; Reference Check</strong> Consent</li>
        </ul>
        <div style="margin: 22px 0;">
          ${setupPasswordUrl ? `<a href="${setupPasswordUrl}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;margin-right:10px;">Set Password &amp; Open Portal</a>` : ''}
          <a href="${preOnboardingUrl}" style="display:inline-block;padding:10px 18px;background:${setupPasswordUrl ? '#0f172a' : '#4f46e5'};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Open Pre-Onboarding</a>
        </div>
        ${setupPasswordUrl ? `<p style="font-size:12px;color:#64748b;">Set Password link: ${setupPasswordUrl}</p>` : ''}
        <p style="font-size:12px;color:#64748b;">Pre-Onboarding link: ${preOnboardingUrl}</p>
      </div>
    `,
  };
};

const resolveOnboardingSetupUrl = async (email, orgId, orgName) => {
  if (!isDeliverableEmail(email)) return null;
  try {
    const user = await prisma.user.findUnique({
      where: { email: String(email).trim().toLowerCase() },
      select: { id: true, email: true, organizationId: true }
    });
    if (!user) return null;
    const jwtHelper = require('../utils/jwtHelper');
    const token = jwtHelper.signToken({
      userId: user.id,
      email: user.email,
      organizationId: orgId || user.organizationId,
      organizationName: orgName || 'HCM Cloud',
      purpose: 'invitation'
    });
    return `${getEmailClientUrl()}/setup-password?token=${encodeURIComponent(token)}`;
  } catch {
    return null;
  }
};

// ─────────────────────────────────────────
// JOB POSTS
// ─────────────────────────────────────────

// GET /api/hr/jobs
const getJobs = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? { organizationId: orgId } : {};

    const jobs = await prisma.jobPost.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { applications: true } }
      }
    });
    const mapped = jobs.map(j => ({
      ...j,
      applications: undefined,
      applicantCount: j._count.applications,
      _count: undefined
    }));
    return res.status(200).json({ success: true, data: mapped });
  } catch (err) { next(err); }
};

// POST /api/hr/jobs
const createJob = async (req, res, next) => {
  try {
    const schema = z.object({
      title: z.string().min(3),
      department: z.string().optional(),
      description: z.string().optional(),
      requirements: z.string().optional(),
      salaryRange: z.string().optional(),
      location: z.string().optional(),
      jobType: z.string().optional(),
      experience: z.string().optional(),
      openings: z.union([z.number(), z.string()]).optional(),
      status: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues?.[0]?.message || parsed.error.errors?.[0]?.message || 'Validation error';
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: msg } });
    }

    if (parsed.data.openings && typeof parsed.data.openings === 'string') {
      parsed.data.openings = parseInt(parsed.data.openings, 10);
    }
    const job = await prisma.jobPost.create({
      data: {
        ...parsed.data,
        organizationId: req.user?.organizationId || parsed.data.organizationId || null,
      }
    });
    return res.status(201).json({ success: true, data: job, message: 'Job posted successfully.' });
  } catch (err) { next(err); }
};

// PUT /api/hr/jobs/:id
const updateJob = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const existing = await prisma.jobPost.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: { message: 'Job post not found.' } });
    }
    if (orgId && req.user?.role !== 'SUPERADMIN' && existing.organizationId && existing.organizationId !== orgId) {
      return res.status(403).json({ success: false, error: { message: 'Access denied: You cannot modify a job belonging to another organization.' } });
    }

    const { title, department, description, requirements, salaryRange, location, jobType, isActive, experience, openings, status } = req.body;

    const parsedOpenings = openings ? parseInt(openings, 10) : undefined;

    const job = await prisma.jobPost.update({
      where: { id: req.params.id },
      data: { title, department, description, requirements, salaryRange, location, jobType, isActive, experience, openings: parsedOpenings, status },
    });

    return res.status(200).json({ success: true, data: job });
  } catch (err) { next(err); }
};

// DELETE /api/hr/jobs/:id
const deleteJob = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const existing = await prisma.jobPost.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: { message: 'Job post not found.' } });
    }
    if (orgId && req.user?.role !== 'SUPERADMIN' && existing.organizationId && existing.organizationId !== orgId) {
      return res.status(403).json({ success: false, error: { message: 'Access denied: You cannot delete a job belonging to another organization.' } });
    }

    await prisma.jobPost.delete({ where: { id: req.params.id } });
    return res.status(200).json({ success: true, message: 'Job deleted.' });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────
// APPLICATIONS & CANDIDATE PIPELINE
// ─────────────────────────────────────────

// GET /api/hr/applications
const getApplications = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? {
      OR: [
        { jobPost: { organizationId: orgId } },
        { candidate: { user: { organizationId: orgId } } }
      ]
    } : {};

    const applications = await prisma.jobApplication.findMany({
      where: whereClause,
      include: {
        jobPost: { select: { title: true, requirements: true, experience: true, location: true, jobType: true, salaryRange: true } },
        candidate: {
          include: { user: { select: { email: true } } },
        },
        interviews: true,
      },
      orderBy: { submittedAt: 'desc' },
    });

    // Auto-advance applications if interviews are completed or offer is accepted
    const acceptedOffers = await prisma.offer.findMany({
      where: { status: 'Accepted' }
    });

    for (const app of applications) {
      const candName = app.candidate?.fullName || app.candidate?.user?.email;
      const hasAcceptedOffer = acceptedOffers.some(o => o.applicationId === app.id || (candName && o.candidate && candName.toLowerCase().includes(o.candidate.toLowerCase())));

      if (hasAcceptedOffer && app.status !== 'HIRED') {
        await prisma.jobApplication.update({
          where: { id: app.id },
          data: { status: 'HIRED' }
        }).catch(() => {});
        app.status = 'HIRED';
      } else if (app.status === 'INTERVIEWING' && app.interviews && app.interviews.length > 0) {
        const hasCompleted = app.interviews.some(i => i.status === 'Completed' || i.status === 'COMPLETED');
        const hasPending = app.interviews.some(i => i.status === 'Scheduled' || i.status === 'SCHEDULED');
        if (hasCompleted && !hasPending) {
          await prisma.jobApplication.update({
            where: { id: app.id },
            data: { status: 'OFFERED' }
          }).catch(() => {});
          app.status = 'OFFERED';
        }
      }
    }

    return res.status(200).json({ success: true, data: applications });
  } catch (err) { next(err); }
};

// POST /api/hr/applications
const createApplication = async (req, res, next) => {
  try {
    const { name, email, role, exp, match, stage } = req.body;
    
    // First, find or create the candidate User
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      const bcrypt = require('bcryptjs');
      const passwordHash = await bcrypt.hash('12345678', 10);
      user = await prisma.user.create({
        data: {
          email,
          passwordHash,
          role: 'CANDIDATE',
          organizationId: req.user?.organizationId || null,
          candidateProfile: {
            create: {
              fullName: name,
              experience: exp,
              skills: `Match:${match}`
            }
          }
        }
      });
    }

    let candProfile = await prisma.candidateProfile.findUnique({ where: { userId: user.id } });
    if (!candProfile) {
       candProfile = await prisma.candidateProfile.create({
          data: {
             userId: user.id,
             fullName: name,
             experience: exp,
          }
       });
    }

    const orgId = req.user?.organizationId || req.tenant?.id || null;

    // Next, find a matching JobPost or create a dummy one for this tenant
    let jobPost = await prisma.jobPost.findFirst({
      where: {
        title: role || 'Open Role',
        ...(orgId ? { organizationId: orgId } : {})
      }
    });
    if (!jobPost) {
      jobPost = await prisma.jobPost.create({
        data: {
          title: role || 'Open Role',
          description: 'Auto-generated job post for manual candidate addition.',
          requirements: '',
          department: 'General',
          organizationId: orgId
        }
      });
    }

    let backendStatus = 'APPLIED';
    const stageMap = {
      'Applied': 'APPLIED',
      'Screening': 'SCREENING',
      'Shortlisted': 'SHORTLISTED',
      'Interview': 'INTERVIEWING',
      'Offer': 'OFFERED',
      'Hired': 'HIRED',
      'Rejected': 'REJECTED'
    };
    if (stage && stageMap[stage]) backendStatus = stageMap[stage];

    const app = await prisma.jobApplication.create({
      data: {
        jobId: jobPost.id,
        candidateId: candProfile.id,
        status: backendStatus
      },
      include: {
        jobPost: { select: { title: true, requirements: true, experience: true, location: true, jobType: true, salaryRange: true } },
        candidate: {
          include: { user: { select: { email: true } } },
        },
        interviews: true,
      }
    });

    if (backendStatus === 'HIRED') {
      const { handleTransition, LifecycleEvents } = require('../services/workflowService');
      await handleTransition(LifecycleEvents.OFFER_ACCEPTED, { applicationId: app.id });
    }

    return res.status(201).json({ success: true, data: app, message: 'Candidate added successfully.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/applications/:id/status
const updateApplicationStatus = async (req, res, next) => {
  try {
    const schema = z.object({
      status: z.enum(['APPLIED', 'SCREENING', 'SHORTLISTED', 'INTERVIEWING', 'OFFERED', 'HIRED', 'REJECTED']),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues?.[0]?.message || parsed.error.errors?.[0]?.message || 'Validation error';
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: msg } });
    }

    // Auto-promote logic when marked as HIRED
    if (parsed.data.status === 'HIRED') {
      const { handleTransition, LifecycleEvents } = require('../services/workflowService');
      // Seed onboarding and auto promote
      await handleTransition(LifecycleEvents.OFFER_ACCEPTED, { applicationId: req.params.id });
      
      const updatedApp = await prisma.jobApplication.findUnique({
        where: { id: req.params.id },
        include: {
          candidate: { select: { userId: true, fullName: true, user: { select: { organization: { select: { name: true } } } } } },
          jobPost: { select: { title: true } }
        }
      });

      return res.status(200).json({ success: true, data: updatedApp, message: 'Candidate hired and automatically promoted to Employee.' });
    }

    const app = await prisma.jobApplication.update({
      where: { id: req.params.id },
      data: { status: parsed.data.status },
      include: {
        candidate: { select: { userId: true, fullName: true, user: { select: { organization: { select: { name: true } } } } } },
        jobPost: { select: { title: true } }
      }
    });

    try {
      const { createNotification } = require('../utils/notificationHelper');
      if (app.candidate && app.candidate.userId) {
        let title = 'Application Update';
        let message = `Your application for ${app.jobPost?.title || 'the role'} is now in status ${parsed.data.status.toLowerCase()}.`;
        let type = 'INFO';
        let link = '/candidate/notifications';

        if (parsed.data.status === 'SCREENING' || parsed.data.status === 'SHORTLISTED') {
          title = 'Shortlist Activation';
          message = `You have been advanced to Screening/Shortlist for the ${app.jobPost?.title || 'role'}.`;
          type = 'SUCCESS';
        } else if (parsed.data.status === 'OFFERED') {
          const orgName = app.candidate?.user?.organization?.name || 'The company';
          title = 'Tactical Offer Payload';
          message = `${orgName} has dispatched a formal career offer for the ${app.jobPost?.title || 'role'} role.`;
          type = 'SUCCESS';
        }

        await createNotification({
          userId: app.candidate.userId,
          title,
          message,
          type,
          link
        });
      }
    } catch (notifErr) {
      console.error('Failed to trigger application status notification:', notifErr);
    }

    return res.status(200).json({ success: true, data: app, message: 'Application status updated.' });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────
// INTERVIEWS
// ─────────────────────────────────────────

// GET /api/hr/interviews
const trackCandidateProfile = async (req, res, next) => {
  try {
    const { action } = req.body; // 'view' or 'download'
    const app = await prisma.jobApplication.findUnique({ where: { id: req.params.id }, select: { candidateId: true } });
    if (!app || !app.candidateId) return res.status(404).json({ success: false, message: 'Application not found' });
    
    const updateData = action === 'download' 
      ? { resumeDownloads: { increment: 1 } }
      : { profileViews: { increment: 1 } };
      
    await prisma.candidateProfile.update({
      where: { id: app.candidateId },
      data: updateData
    });
    return res.status(200).json({ success: true, message: 'Tracked successfully' });
  } catch (err) {
    next(err);
  }
};

const getInterviews = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? {
      OR: [
        { application: { jobPost: { organizationId: orgId } } },
        { application: { candidate: { user: { organizationId: orgId } } } },
        { interviewer: { organizationId: orgId } }
      ]
    } : {};

    const interviews = await prisma.interview.findMany({
      where: whereClause,
      include: {
        application: {
          include: {
            candidate: { include: { user: { select: { email: true } } } },
            jobPost: { select: { title: true } },
          },
        },
        interviewer: { select: { fullName: true, employeeId: true, user: { select: { email: true } } } },
      },
      orderBy: { dateTime: 'asc' },
    });

    return res.status(200).json({ success: true, data: interviews });
  } catch (err) { next(err); }
};

const resolveDateTime = (date, time, existingDateTime) => {
  let datePart = date;
  let timePart = time || '10:00';
  
  if (!datePart && existingDateTime) {
    const existingD = new Date(existingDateTime);
    if (!isNaN(existingD.getTime())) {
      datePart = `${existingD.getFullYear()}-${String(existingD.getMonth() + 1).padStart(2, '0')}-${String(existingD.getDate()).padStart(2, '0')}`;
    }
  }

  if (datePart) {
    const dateStr = String(datePart).trim();
    // Check for DD/MM/YYYY or DD-MM-YYYY
    const dmy = dateStr.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (dmy) {
      datePart = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    } else {
      const ymd = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (ymd) {
        datePart = `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
      }
    }
    
    // Check timePart format (HH:MM or HH:MM:SS)
    const timeMatch = String(timePart).match(/^(\d{1,2}):(\d{2})/);
    if (timeMatch) {
      timePart = `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}:00`;
    }
    
    const parsed = new Date(`${datePart}T${timePart}`);
    if (!isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return null;
};

// POST /api/hr/interviews
// Accepts either structured IDs OR friendly fields (candidateName, role, date, time)
const scheduleInterview = async (req, res, next) => {
  try {
    const { applicationId, interviewerId, dateTime, meetingLink, candidate, role, date, time, round, type } = req.body;
    const orgId = req.user?.organizationId || req.tenant?.id || null;

    let resolvedAppId = applicationId;
    let resolvedInterviewerId = interviewerId;
    let resolvedDateTime = dateTime ? new Date(dateTime) : null;

    // Build dateTime from separate date + time
    if (!resolvedDateTime && (date || time)) {
      resolvedDateTime = resolveDateTime(date, time, null);
    }
    if (!resolvedDateTime) {
      resolvedDateTime = new Date();
    }

    // Auto-resolve applicationId from candidate name/email
    if (!resolvedAppId && candidate) {
      const app = await prisma.jobApplication.findFirst({
        where: {
          OR: [
            { candidate: { fullName: { contains: candidate } } },
            { candidate: { user: { email: { contains: candidate } } } },
          ],
          ...(orgId ? {
            OR: [
              { jobPost: { organizationId: orgId } },
              { candidate: { user: { organizationId: orgId } } }
            ]
          } : {})
        },
        orderBy: { submittedAt: 'desc' },
      });
      if (app) {
        resolvedAppId = app.id;
      } else {
        // Create a minimal application for this candidate
        let user = await prisma.user.findFirst({ where: { email: { contains: candidate } } });
        if (!user) {
          const bcryptLib = require('bcryptjs');
          const hash = await bcryptLib.hash('12345678', 10);
          user = await prisma.user.create({
            data: {
              email: `${candidate.toLowerCase().replace(/\s+/g, '.')}@candidate.local`,
              passwordHash: hash,
              role: 'CANDIDATE',
              organizationId: orgId,
              candidateProfile: { create: { fullName: candidate } },
            },
          });
        }
        let candProfile = await prisma.candidateProfile.findUnique({ where: { userId: user.id } });
        if (!candProfile) {
          candProfile = await prisma.candidateProfile.create({ data: { userId: user.id, fullName: candidate } });
        }
        let jobPost = await prisma.jobPost.findFirst({
          where: {
            title: role || 'Open Role',
            ...(orgId ? { organizationId: orgId } : {})
          }
        });
        if (!jobPost) {
          jobPost = await prisma.jobPost.create({
            data: {
              title: role || 'Open Role',
              description: 'Auto-created for interview scheduling.',
              requirements: '',
              organizationId: orgId
            }
          });
        }
        const newApp = await prisma.jobApplication.create({ data: { jobId: jobPost.id, candidateId: candProfile.id, status: 'INTERVIEWING' } });
        resolvedAppId = newApp.id;
      }
    }

    if (!resolvedAppId) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'applicationId or candidate name is required.' } });
    }

    // Auto-resolve interviewerId - pick first employee from this tenant if not provided
    if (!resolvedInterviewerId) {
      const emp = await prisma.employeeProfile.findFirst({
        where: orgId ? { organizationId: orgId } : {},
        orderBy: { joiningDate: 'asc' }
      });
      if (emp) resolvedInterviewerId = emp.id;
      else return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No interviewers available. Create an employee first.' } });
    }

    // Update application status to INTERVIEWING
    await prisma.jobApplication.update({
      where: { id: resolvedAppId },
      data: { status: 'INTERVIEWING' },
    }).catch(() => {}); // ignore if already INTERVIEWING

    const interview = await prisma.interview.create({
      data: {
        applicationId: resolvedAppId,
        interviewerId: resolvedInterviewerId,
        dateTime: resolvedDateTime,
        meetingLink: meetingLink || null,
        status: 'Scheduled',
        round: round || 'Technical Round',
        type: type || 'Video Call',
      },
      include: {
        application: {
          include: {
            candidate: { include: { user: { select: { email: true } } } },
            jobPost: { select: { title: true } },
          },
        },
        interviewer: { select: { fullName: true, employeeId: true, user: { select: { email: true } } } },
      },
    });

    try {
      const { createNotification } = require('../utils/notificationHelper');
      // Notify Candidate
      if (interview.application?.candidate?.userId) {
        const interviewTimeStr = new Date(interview.dateTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        await createNotification({
          userId: interview.application.candidate.userId,
          title: 'Interview Confirmation',
          message: `Interview scheduled with ${interview.interviewer?.fullName || 'HR Team'} tomorrow at ${interviewTimeStr}.`,
          type: 'INFO',
          link: '/candidate/interviews'
        });
      }
      
      // Notify Interviewer (Employee)
      const interviewerUser = await prisma.employeeProfile.findUnique({
        where: { id: resolvedInterviewerId },
        select: { userId: true }
      });
      if (interviewerUser && interviewerUser.userId) {
        await createNotification({
          userId: interviewerUser.userId,
          title: 'Interview Assignment',
          message: `You have been assigned to conduct an interview for ${interview.application?.candidate?.fullName || 'a candidate'} on ${new Date(interview.dateTime).toLocaleString()}.`,
          type: 'INFO',
          link: '/employee/dashboard'
        });
      }

      // Send Outbound Emails to Candidate & Interviewer
      await dispatchInterviewEmails(interview, { fallbackCandidate: candidate, fallbackRole: role, isReschedule: false });
    } catch (notifErr) {
      console.error('Failed to trigger interview schedule notifications:', notifErr);
    }

    return res.status(201).json({ success: true, data: interview, message: 'Interview scheduled.' });
  } catch (err) { next(err); }
};

// PUT /api/hr/interviews/:id
const updateInterview = async (req, res, next) => {
  try {
    const { dateTime, date, time, meetingLink, round, type, status, interviewerId, candidate } = req.body;

    const existing = await prisma.interview.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Interview not found' } });
    }

    const updateData = {};
    if (dateTime) {
      updateData.dateTime = new Date(dateTime);
    } else if (date || time) {
      const resolved = resolveDateTime(date, time, existing.dateTime);
      if (resolved) updateData.dateTime = resolved;
    }
    if (meetingLink !== undefined) updateData.meetingLink = meetingLink;
    if (round) updateData.round = round;
    if (type) updateData.type = type;
    if (status) updateData.status = status;
    if (interviewerId) updateData.interviewerId = interviewerId;

    const updated = await prisma.interview.update({
      where: { id: req.params.id },
      data: updateData,
      include: {
        application: {
          include: {
            candidate: { include: { user: { select: { email: true } } } },
            jobPost: { select: { title: true } },
          },
        },
        interviewer: { select: { fullName: true, employeeId: true, user: { select: { email: true } } } },
      },
    });

    if (updated.applicationId) {
      const allAppInterviews = await prisma.interview.findMany({
        where: { applicationId: updated.applicationId }
      });
      const hasCompleted = allAppInterviews.some(i => i.status === 'Completed' || i.status === 'COMPLETED');
      const hasPending = allAppInterviews.some(i => i.status === 'Scheduled' || i.status === 'SCHEDULED');
      
      if (hasCompleted && !hasPending) {
        await prisma.jobApplication.update({
          where: { id: updated.applicationId },
          data: { status: 'OFFERED' }
        }).catch(() => {});
      }
    }

    if (dateTime || date || time || meetingLink !== undefined || round || type || interviewerId) {
      const statusLower = (updated.status || '').toLowerCase();
      if (statusLower !== 'cancelled' && statusLower !== 'completed') {
        await dispatchInterviewEmails(updated, { fallbackCandidate: candidate, isReschedule: true }).catch((e) => {
          console.error('Failed to send interview reschedule email:', e.message);
        });
      }
    }

    return res.status(200).json({ success: true, data: updated, message: 'Interview updated.' });
  } catch (err) { next(err); }
};

// DELETE /api/hr/interviews/:id
const deleteInterviewById = async (req, res, next) => {
  try {
    await prisma.interview.delete({ where: { id: req.params.id } });
    return res.status(200).json({ success: true, message: 'Interview deleted.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/interviews/:id/status
const updateInterviewStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Status is required.' } });

    const updated = await prisma.interview.update({
      where: { id: req.params.id },
      data: { status },
    });

    if (updated.applicationId) {
      const allAppInterviews = await prisma.interview.findMany({
        where: { applicationId: updated.applicationId }
      });
      const hasCompleted = allAppInterviews.some(i => i.status === 'Completed' || i.status === 'COMPLETED');
      const hasPending = allAppInterviews.some(i => i.status === 'Scheduled' || i.status === 'SCHEDULED');
      
      if (hasCompleted && !hasPending) {
        await prisma.jobApplication.update({
          where: { id: updated.applicationId },
          data: { status: 'OFFERED' }
        }).catch(() => {});
      }
    }

    return res.status(200).json({ success: true, data: updated, message: 'Interview status updated.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/interviews/:id/feedback
const submitInterviewFeedback = async (req, res, next) => {
  try {
    const { feedback, rating } = req.body;

    const updated = await prisma.interview.update({
      where: { id: req.params.id },
      data: { feedback, rating: rating ? parseInt(rating) : null },
    });

    return res.status(200).json({ success: true, data: updated, message: 'Feedback submitted.' });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────
// EMPLOYEE MANAGEMENT (HR creating employees)
// ─────────────────────────────────────────
const bcrypt = require('bcryptjs');

// GET /api/hr/employees
const getAllEmployees = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? { organizationId: orgId } : {};

    const employees = await prisma.employeeProfile.findMany({
      where: whereClause,
      include: {
        department: true,
        user: { select: { email: true, role: true, isActive: true } },
        manager: { select: { fullName: true } },
      },
      orderBy: { joiningDate: 'desc' },
    });

    return res.status(200).json({ success: true, data: employees, meta: { total: employees.length } });
  } catch (err) { next(err); }
};

// POST /api/hr/employees  (onboard new employee)
const onboardEmployee = async (req, res, next) => {
  try {
    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(6),
      role: z.enum(['HR', 'MANAGER', 'EMPLOYEE']),
      fullName: z.string().min(2),
      employeeId: z.string().min(2),
      phone: z.string().optional(),
      departmentId: z.string().optional(),
      managerId: z.string().optional(),
      joiningDate: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues?.[0]?.message || parsed.error.errors?.[0]?.message || 'Validation error';
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: msg } });
    }

    const { email, password, role, fullName, employeeId, phone, departmentId, managerId, joiningDate } = parsed.data;

    // Check duplicate email
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ success: false, error: { code: 'EMAIL_TAKEN', message: 'Email already in use.' } });

    // Check duplicate employeeId
    const orgId = req.user?.organizationId || req.tenant?.id;
    const existingEmpId = await prisma.employeeProfile.findFirst({
      where: {
        employeeId,
        ...(orgId ? { organizationId: orgId } : {})
      }
    });
    if (existingEmpId) return res.status(409).json({ success: false, error: { code: 'EMPID_TAKEN', message: 'Employee ID already in use.' } });

    const passwordHash = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        role,
        organizationId: req.user.organizationId || null,
        employeeProfile: {
          create: {
            employeeId,
            fullName,
            phone,
            departmentId: departmentId || null,
            managerId: managerId || null,
            joiningDate: joiningDate ? new Date(joiningDate) : new Date(),
          },
        },
      },
      include: { employeeProfile: true },
    });

    return res.status(201).json({ success: true, data: user, message: 'Employee onboarded successfully.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/employees/:id/deactivate
const deactivateEmployee = async (req, res, next) => {
  try {
    const profile = await prisma.employeeProfile.findUnique({
      where: { id: req.params.id },
    });
    if (!profile) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Employee not found.' } });

    // Update active user status
    await prisma.user.update({
      where: { id: profile.userId },
      data: { isActive: false, status: 'Inactive' },
    });

    // Update employee profile lifecycle status to TERMINATED
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: { lifecycleStatus: 'TERMINATED' }
    });

    // Handle ExitLifecycle entry if not already present
    const existingExit = await prisma.exitLifecycle.findFirst({
      where: { employeeId: profile.id }
    });
    if (!existingExit) {
      await prisma.exitLifecycle.create({
        data: {
          employeeId: profile.id,
          exitType: 'TERMINATION',
          status: 'COMPLETED',
          lastWorkingDay: new Date(),
          itClearance: true,
          financeClearance: true,
          hrClearance: true,
          reason: 'Manual deactivation'
        }
      });
    } else if (existingExit.status !== 'COMPLETED') {
      await prisma.exitLifecycle.update({
        where: { id: existingExit.id },
        data: {
          status: 'COMPLETED',
          itClearance: true,
          financeClearance: true,
          hrClearance: true
        }
      });
    }

    // Centralized Audit Log
    await prisma.auditLog.create({
      data: {
        userId: profile.userId,
        action: 'EMPLOYEE_DEACTIVATED',
        details: 'Account manually deactivated and marked as terminated.',
        ipAddress: req.ip || req.socket.remoteAddress
      }
    });

    return res.status(200).json({ success: true, message: 'Employee deactivated and exit completed.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/employees/:id/confirm-probation
const confirmEmployeeProbation = async (req, res, next) => {
  try {
    const { handleTransition, LifecycleEvents } = require('../services/workflowService');
    await handleTransition(LifecycleEvents.CONFIRMED, {
      employeeId: req.params.id
    });
    return res.status(200).json({ success: true, message: 'Employee probation confirmed successfully.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/employees/:id/extend-probation
const extendEmployeeProbation = async (req, res, next) => {
  try {
    const { months } = req.body;
    const extensionMonths = parseInt(months) || 3;

    const profile = await prisma.employeeProfile.findUnique({
      where: { id: req.params.id }
    });
    if (!profile) return res.status(404).json({ success: false, error: { message: 'Employee profile not found.' } });

    const currentEnd = profile.probationEnd ? new Date(profile.probationEnd) : new Date();
    const newEnd = new Date(currentEnd.setMonth(currentEnd.getMonth() + extensionMonths));
    const currentReview = profile.probationReviewDate ? new Date(profile.probationReviewDate) : new Date();
    const newReview = new Date(currentReview.setMonth(currentReview.getMonth() + extensionMonths));

    const updated = await prisma.employeeProfile.update({
      where: { id: req.params.id },
      data: {
        probationEnd: newEnd,
        probationReviewDate: newReview,
        probationExtension: (profile.probationExtension || 0) + extensionMonths,
        probationStatus: 'EXTENDED'
      }
    });

    const { createNotification } = require('../utils/notificationHelper');
    await createNotification({
      userId: profile.userId,
      title: 'Probation Extended',
      message: `Your probation period has been extended by ${extensionMonths} months. New end date is ${newEnd.toLocaleDateString()}.`,
      type: 'WARNING',
      link: '/employee/profile'
    });

    return res.status(200).json({ success: true, data: updated, message: `Probation extended by ${extensionMonths} months.` });
  } catch (err) { next(err); }
};

// POST /api/hr/terminate (initiate exit/termination with scheduled date and automated email dispatch)
const initiateTermination = async (req, res, next) => {
  try {
    const {
      employeeId,
      reason,
      lastWorkingDay,
      exitType = 'TERMINATION',
      sendNoticeEmail = true,
      notifyManager = true,
      comments
    } = req.body;

    if (!employeeId || !lastWorkingDay) {
      return res.status(400).json({ success: false, error: { message: 'Employee ID and Last Working Day are required.' } });
    }

    const result = await scheduleOrExecuteTermination({
      employeeId,
      lastWorkingDay,
      reason,
      exitType,
      sendNoticeEmail,
      notifyManager,
      comments,
      actorUserId: req.user?.userId || req.user?.id
    });

    return res.status(201).json({
      success: true,
      data: result.exit,
      message: result.message,
      emailDispatched: result.emailDispatched,
      isImmediate: result.isImmediate,
      scheduledDate: result.scheduledDate,
      formattedLwd: result.formattedLwd
    });
  } catch (err) {
    if (err.message && (err.message.includes('already in progress') || err.message.includes('exists'))) {
      return res.status(409).json({ success: false, error: { message: err.message } });
    }
    if (err.message && err.message.includes('not found')) {
      return res.status(404).json({ success: false, error: { message: err.message } });
    }
    next(err);
  }
};

// GET /api/hr/exits
const getExitsList = async (req, res, next) => {
  try {
    // Process any overdue scheduled terminations so statuses are fresh
    try {
      await processScheduledTerminations();
    } catch (sweepErr) {
      console.warn('[HRController] Scheduled exits sweep warning:', sweepErr.message);
    }

    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? { employee: { organizationId: orgId } } : {};

    const exits = await prisma.exitLifecycle.findMany({
      where: whereClause,
      include: {
        employee: {
          select: {
            id: true,
            employeeId: true,
            fullName: true,
            joiningDate: true,
            lifecycleStatus: true,
            department: { select: { name: true } },
            user: { select: { email: true, isActive: true, status: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    return res.status(200).json({ success: true, data: exits });
  } catch (err) { next(err); }
};

// POST /api/hr/exits/process-scheduled
const triggerScheduledTerminationsSweep = async (req, res, next) => {
  try {
    const result = await processScheduledTerminations();
    return res.status(200).json({
      success: true,
      message: `Scheduled terminations sweep completed. ${result.processedCount || 0} records processed.`,
      data: result
    });
  } catch (err) { next(err); }
};

// PATCH /api/hr/resignations/:id
const reviewResignationHr = async (req, res, next) => {
  try {
    const { status, hrComment, finalLastWorkingDay } = req.body;
    const exitId = req.params.id;

    const hrProfile = await prisma.employeeProfile.findUnique({
      where: { userId: req.user.userId }
    });

    const exit = await prisma.exitLifecycle.findUnique({
      where: { id: exitId },
      include: { employee: true }
    });

    if (!exit) {
      return res.status(404).json({ success: false, error: { message: 'Resignation not found.' } });
    }

    const orgId = req.user.organizationId || (await prisma.user.findUnique({ where: { id: req.user.userId } })).organizationId;
    const workflowActive = await isWorkflowEnabled('ExitLifecycle', orgId);

    if (workflowActive) {
      // DYNAMIC WORKFLOW INTERCEPT
      const action = status === 'APPROVED' ? 'APPROVE' : 'REJECT';
      const result = await processApproval('ExitLifecycle', exitId, req.user.userId, action, hrComment || '');
      
      let newStatus = exit.status;
      if (result.finalized) {
        newStatus = action === 'APPROVE' ? 'APPROVED' : 'REJECTED_BY_HR';
      } else if (result.nextStepConfig && result.nextStepConfig.approverRole && result.nextStepConfig.approverRole.toUpperCase() === 'HR') {
        newStatus = 'PENDING_HR_APPROVAL';
      }

      const updated = await prisma.exitLifecycle.update({
        where: { id: exitId },
        data: {
          status: newStatus,
          hrId: hrProfile ? hrProfile.id : req.user.userId,
          hrComment,
          hrDecisionDate: new Date(),
          ...(finalLastWorkingDay && { finalLastWorkingDay: new Date(finalLastWorkingDay) }),
          ...(action === 'APPROVE' && { lastWorkingDay: finalLastWorkingDay ? new Date(finalLastWorkingDay) : exit.lastWorkingDay }) // sync LWD
        }
      });

      return res.status(200).json({ success: true, data: updated, message: 'Resignation HR review processed via workflow.' });
    }

    // LEGACY FLOW
    if (!['APPROVED', 'REJECTED_BY_HR'].includes(status)) {
      return res.status(400).json({ success: false, error: { message: 'Invalid status for HR review.' } });
    }

    const updated = await prisma.exitLifecycle.update({
      where: { id: exitId },
      data: {
        status,
        hrId: hrProfile ? hrProfile.id : req.user.userId,
        hrComment,
        hrDecisionDate: new Date(),
        ...(finalLastWorkingDay && { finalLastWorkingDay: new Date(finalLastWorkingDay) }),
        ...(status === 'APPROVED' && { lastWorkingDay: finalLastWorkingDay ? new Date(finalLastWorkingDay) : exit.lastWorkingDay }) // sync LWD
      }
    });

    const { createNotification } = require('../utils/notificationHelper');
    if (status === 'APPROVED') {
      await createNotification({
        userId: exit.employee.userId,
        title: 'Resignation Approved',
        message: `HR has approved your resignation. Your final LWD is ${finalLastWorkingDay || exit.lastWorkingDay}.`,
        type: 'INFO',
        link: '/employee/dashboard'
      });
      // Optionally notify IT/Finance here for clearance initiation
    } else if (status === 'REJECTED_BY_HR') {
      await createNotification({
        userId: exit.employee.userId,
        title: 'Resignation Rejected',
        message: `HR has rejected your resignation request.`,
        type: 'WARNING',
        link: '/employee/dashboard'
      });
    }

    return res.status(200).json({ success: true, data: updated, message: 'Resignation HR review completed.' });
  } catch (err) { next(err); }
};


// PATCH /api/hr/exits/:id/clearance
const updateClearanceStatus = async (req, res, next) => {
  try {
    const { itClearance, financeClearance, hrClearance, exitInterviewFeedback, exitInterviewRating } = req.body;
    
    const updateData = {};
    if (itClearance !== undefined) updateData.itClearance = itClearance;
    if (financeClearance !== undefined) updateData.financeClearance = financeClearance;
    if (hrClearance !== undefined) updateData.hrClearance = hrClearance;
    if (exitInterviewFeedback !== undefined) updateData.exitInterviewFeedback = exitInterviewFeedback;
    if (exitInterviewRating !== undefined) updateData.exitInterviewRating = parseInt(exitInterviewRating);

    // If all clearances are set to true, advance status automatically
    const current = await prisma.exitLifecycle.findUnique({
      where: { id: req.params.id }
    });
    if (!current) return res.status(404).json({ success: false, error: { message: 'Exit record not found.' } });

    const finalIT = itClearance !== undefined ? itClearance : current.itClearance;
    const finalFinance = financeClearance !== undefined ? financeClearance : current.financeClearance;
    const finalHR = hrClearance !== undefined ? hrClearance : current.hrClearance;

    if (finalIT && finalFinance && finalHR) {
      updateData.status = 'CLEARANCE_IN_PROGRESS';
    }

    const updated = await prisma.exitLifecycle.update({
      where: { id: req.params.id },
      data: updateData,
      include: { employee: true }
    });

    return res.status(200).json({ success: true, data: updated, message: 'Clearance checklist updated.' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/exits/:id/finalize
const finalizeExit = async (req, res, next) => {
  try {
    const { handleTransition, LifecycleEvents } = require('../services/workflowService');
    await handleTransition(LifecycleEvents.CLEARANCE_DONE, {
      exitId: req.params.id
    });
    return res.status(200).json({ success: true, message: 'Employee exit finalized and account deactivated.' });
  } catch (err) { next(err); }
};

// GET /api/hr/leaves  (all pending leaves)
const getAllLeaves = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? { user: { organizationId: orgId } } : {};

    const leaves = await prisma.leaveRequest.findMany({
      where: whereClause,
      include: {
        user: {
          select: { email: true, employeeProfile: { select: { fullName: true, employeeId: true, avatarUrl: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const activeWorkflowLogs = await prisma.approvalLog.findMany({
      where: {
        entityId: { in: leaves.map(r => r.id) },
        entityType: 'LeaveRequest',
        status: 'Pending'
      },
      include: {
        approver: { include: { user: true } }
      }
    });

    const pendingLogMap = {};
    activeWorkflowLogs.forEach(l => {
      pendingLogMap[l.entityId] = l;
    });

    const leavesWithRole = leaves.map(req => {
      let pendingRole = null;
      if (req.status === 'Pending' && pendingLogMap[req.id]) {
        pendingRole = pendingLogMap[req.id].approver?.user?.role;
      }
      return {
        ...req,
        pendingApproverRole: pendingRole
      };
    });

    return res.status(200).json({ success: true, data: leavesWithRole });
  } catch (err) { next(err); }
};

// GET /api/hr/tickets  (all support tickets)
const getAllTickets = async (req, res, next) => {
  try {
    const organizationId = req.user?.organizationId || req.tenant?.id;
    const tickets = await prisma.supportTicket.findMany({
      where: organizationId ? { user: { organizationId } } : {},
      include: {
        user: { 
          select: { 
            id: true, 
            email: true, 
            role: true, 
            employeeProfile: { 
              select: { 
                fullName: true, 
                avatarUrl: true, 
                department: { select: { name: true } } 
              } 
            } 
          } 
        },
        messages: { 
          include: { 
            sender: { 
              select: { 
                id: true, 
                email: true, 
                role: true, 
                employeeProfile: { select: { fullName: true, avatarUrl: true } } 
              } 
            } 
          },
          orderBy: { createdAt: 'asc' }
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.status(200).json({ success: true, data: tickets });
  } catch (err) { next(err); }
};

// POST /api/hr/tickets
const createTicket = async (req, res, next) => {
  try {
    const { to, subject, message, category, priority } = req.body;
    if (!to || !subject || !message) {
      return res.status(400).json({ success: false, error: { message: 'Recipient, Subject and Message are required.' } });
    }

    // Resolve 'to' (can be userId or employeeProfile.id)
    let targetUserId = to;
    const empProfile = await prisma.employeeProfile.findFirst({
      where: { OR: [{ id: to }, { userId: to }] },
      select: { userId: true }
    });
    if (empProfile && empProfile.userId) {
      targetUserId = empProfile.userId;
    }

    const ticket = await prisma.supportTicket.create({
      data: {
        userId: targetUserId,
        subject,
        category: category || 'General',
        priority: priority || 'Medium',
        status: 'OPEN',
        messages: {
          create: {
            senderId: req.user.userId,
            text: message,
          }
        }
      },
      include: {
        user: { select: { email: true, employeeProfile: { select: { fullName: true, avatarUrl: true } } } },
        messages: { include: { sender: true } }
      }
    });

    return res.status(201).json({ success: true, data: ticket });
  } catch (err) { next(err); }
};

// POST /api/hr/tickets/:id/reply
const replyTicket = async (req, res, next) => {
  try {
    const { text, attachmentUrl, attachmentBase64 } = req.body;
    let finalAttachmentUrl = attachmentUrl || (req.file ? `/uploads/${req.file.filename}` : null);
    if (!finalAttachmentUrl && attachmentBase64) {
      finalAttachmentUrl = await handleBase64Field(attachmentBase64, null, { folder: 'hcm/chat', filenamePrefix: 'chat' });
    }
    if (!text && !finalAttachmentUrl) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Reply text or attachment is required.' } });

    const msg = await prisma.ticketMessage.create({
      data: { ticketId: req.params.id, senderId: req.user.userId, text: text || '', attachmentUrl: finalAttachmentUrl },
      include: {
        sender: { select: { id: true, email: true, role: true, employeeProfile: { select: { fullName: true, avatarUrl: true } } } },
        ticket: { select: { userId: true, subject: true } }
      }
    });

    if (msg.ticket?.userId && msg.ticket.userId !== req.user.userId) {
      const { createNotification } = require('../utils/notificationHelper');
      await createNotification({
        userId: msg.ticket.userId,
        title: 'HR Replied to Your Ticket',
        message: `HR replied on "${msg.ticket.subject || 'Support Ticket'}".`,
        type: 'INFO',
        link: '/employee/help'
      }).catch(() => {});
    }

    return res.status(201).json({ success: true, data: msg });
  } catch (err) { next(err); }
};

// PATCH /api/hr/tickets/:id/status
const updateTicketStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    const updated = await prisma.supportTicket.update({
      where: { id: req.params.id },
      data: { status },
    });

    try {
      const { createNotification } = require('../utils/notificationHelper');
      await createNotification({
        userId: updated.userId,
        title: 'Support Ticket Update',
        message: `Your support ticket "${updated.subject}" status has been updated to ${status}.`,
        type: 'INFO',
        link: '/employee/help'
      });
    } catch (notifErr) {
      console.error('Failed to trigger support ticket status notification:', notifErr);
    }

    return res.status(200).json({ success: true, data: updated });
  } catch (err) { next(err); }
};

// GET /api/hr/offers
const getOffers = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    const whereClause = orgId ? {
      OR: [
        { application: { jobPost: { organizationId: orgId } } },
        { application: { candidate: { user: { organizationId: orgId } } } }
      ]
    } : {};

    const offers = await prisma.offer.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    });
    return res.status(200).json({ success: true, data: offers });
  } catch (err) { next(err); }
};

// POST /api/hr/offers
const createOffer = async (req, res, next) => {
  try {
    const { candidate, role, salary, joiningDate, status, sentDate, applicationId, letterContent } = req.body;
    
    let resolvedAppId = applicationId;
    if (!resolvedAppId && candidate) {
      const matchedApp = await prisma.jobApplication.findFirst({
        where: {
          OR: [
            { candidate: { fullName: { contains: candidate } } },
            { candidate: { user: { email: { contains: candidate } } } },
          ]
        },
        orderBy: { submittedAt: 'desc' }
      });
      if (matchedApp) resolvedAppId = matchedApp.id;
    }

    const offerData = {
      applicationId: resolvedAppId || null,
      candidate,
      role,
      salary: salary || '',
      joiningDate: joiningDate || '',
      status: status || 'Sent',
      sentDate: sentDate || new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      letterContent: letterContent || null
    };

    const existingOffer = resolvedAppId
      ? await prisma.offer.findUnique({ where: { applicationId: resolvedAppId } })
      : null;

    const offer = existingOffer
      ? await prisma.offer.update({
          where: { id: existingOffer.id },
          data: {
            candidate: offerData.candidate,
            role: offerData.role,
            salary: offerData.salary,
            joiningDate: offerData.joiningDate,
            status: offerData.status,
            sentDate: offerData.sentDate,
            ...(offerData.letterContent ? { letterContent: offerData.letterContent } : {})
          }
        })
      : await prisma.offer.create({ data: offerData });

    if (resolvedAppId) {
      const { handleTransition, LifecycleEvents } = require('../services/workflowService');
      if (status === 'Accepted') {
        await prisma.jobApplication.update({
          where: { id: resolvedAppId },
          data: { status: 'HIRED' }
        }).catch(() => {});
        await handleTransition(LifecycleEvents.OFFER_ACCEPTED, { applicationId: resolvedAppId }).catch(() => {});
      } else {
        await handleTransition(LifecycleEvents.OFFERED, { applicationId: resolvedAppId }).catch(() => {});
      }
    }

    if ((offer.status || '').toLowerCase() === 'sent') {
      const orgId = req.user?.organizationId || req.tenant?.id || null;
      await dispatchOfferEmail(offer, resolvedAppId, orgId);
    }

    return res.status(201).json({ success: true, data: offer });
  } catch (err) { next(err); }
};

// PUT /api/hr/offers/:id
const updateOffer = async (req, res, next) => {
  try {
    const { candidate, role, salary, joiningDate, status, sentDate, letterContent, applicationId } = req.body;
    
    const previousOffer = await prisma.offer.findUnique({ where: { id: req.params.id }, select: { status: true } });

    const offer = await prisma.offer.update({
      where: { id: req.params.id },
      data: {
        candidate,
        role,
        salary,
        joiningDate,
        status,
        sentDate,
        letterContent,
        ...(applicationId ? { applicationId } : {})
      }
    });

    if ((status || '').toLowerCase() === 'sent') {
      const orgId = req.user?.organizationId || req.tenant?.id || null;
      await dispatchOfferEmail(offer, offer.applicationId || applicationId, orgId);
    }

    if (status === 'Accepted') {
      let resolvedAppId = offer.applicationId || applicationId;
      if (!resolvedAppId && offer.candidate) {
        const matchedApp = await prisma.jobApplication.findFirst({
          where: {
            OR: [
              { candidate: { fullName: { contains: offer.candidate } } },
              { candidate: { user: { email: { contains: offer.candidate } } } },
            ]
          },
          orderBy: { submittedAt: 'desc' }
        });
        if (matchedApp) resolvedAppId = matchedApp.id;
      }

      if (resolvedAppId) {
        await prisma.jobApplication.update({
          where: { id: resolvedAppId },
          data: { status: 'HIRED' }
        }).catch(() => {});

        const { handleTransition, LifecycleEvents } = require('../services/workflowService');
        await handleTransition(LifecycleEvents.OFFER_ACCEPTED, { applicationId: resolvedAppId }).catch((e) => {
          console.error("Failed to trigger workflow on offer accept:", e);
        });
      }
    }

    return res.status(200).json({ success: true, data: offer });
  } catch (err) { next(err); }
};

// DELETE /api/hr/offers/:id
const deleteOffer = async (req, res, next) => {
  try {
    await prisma.offer.delete({
      where: { id: req.params.id }
    });
    return res.status(200).json({ success: true, message: 'Offer deleted successfully.' });
  } catch (err) { next(err); }
};

// DELETE /api/hr/applications/:id
const deleteApplication = async (req, res, next) => {
  try {
    const { id } = req.params;
    await prisma.jobApplication.delete({
      where: { id }
    });
    return res.status(200).json({ success: true, message: 'Application deleted successfully.' });
  } catch (err) { next(err); }
};

// ============================================================
// ONBOARDING
// ============================================================

// GET /api/hr/onboarding
const getOnboardingTasks = async (req, res, next) => {
  try {
    const orgId = req.user?.organizationId || req.tenant?.id;
    let whereClause = {};
    if (orgId) {
      const orgUsers = await prisma.user.findMany({
        where: { organizationId: orgId },
        select: { email: true }
      });
      const orgEmails = orgUsers.map((u) => u.email).filter(Boolean);
      whereClause = {
        OR: [
          { application: { jobPost: { organizationId: orgId } } },
          { application: { candidate: { user: { organizationId: orgId } } } },
          ...(orgEmails.length > 0 ? [{ AND: [{ applicationId: null }, { email: { in: orgEmails } }] }] : [])
        ]
      };
    }

    const tasks = await prisma.onboarding.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    });
    return res.status(200).json({ success: true, data: tasks });
  } catch (err) { next(err); }
};

// POST /api/hr/onboarding
const createOnboardingTask = async (req, res, next) => {
  try {
    const { name, email, phone, role, department, manager, joiningDate, progress, status, avatar } = req.body;
    const task = await prisma.onboarding.create({
      data: {
        name,
        email,
        phone,
        role,
        department,
        manager,
        joiningDate,
        progress: progress || 0,
        status: status || 'Not Started',
        avatar
      }
    });

    if (isDeliverableEmail(task.email)) {
      const orgId = req.user?.organizationId || req.tenant?.id || null;
      const org = orgId ? await prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } }).catch(() => null) : null;
      const orgName = org?.name || 'HCM Cloud';
      const setupPasswordUrl = await resolveOnboardingSetupUrl(task.email, orgId, orgName);
      const packetEmail = buildOnboardingPacketEmail({
        name: task.name,
        role: task.role,
        department: task.department,
        joiningDate: task.joiningDate,
        orgName,
        setupPasswordUrl,
      });
      await sendEmail({ to: task.email, ...packetEmail }).catch((e) => {
        console.error('[OnboardingEmail] Failed to send initial packet:', e.message);
      });
    }

    const { triggerITProvisioningWorkflow } = require('./approvalWorkflow.controller');
    await triggerITProvisioningWorkflow({
      orgId: req.user?.organizationId || req.tenant?.id || null,
      employeeName: task.name,
      role: task.role,
      joiningDate: task.joiningDate,
    }).catch(() => {});

    return res.status(201).json({ success: true, data: task });
  } catch (err) { next(err); }
};

// PUT /api/hr/onboarding/:id
const updateOnboardingTask = async (req, res, next) => {
  try {
    const { progress, status, name, email, phone, role, department, manager, joiningDate, avatar } = req.body;
    const updateData = {};
    if (progress !== undefined) updateData.progress = progress;
    if (status !== undefined) updateData.status = status;
    if (name !== undefined) updateData.name = name;
    if (email !== undefined) updateData.email = email;
    if (phone !== undefined) updateData.phone = phone;
    if (role !== undefined) updateData.role = role;
    if (department !== undefined) updateData.department = department;
    if (manager !== undefined) updateData.manager = manager;
    if (joiningDate !== undefined) updateData.joiningDate = joiningDate;
    if (avatar !== undefined) updateData.avatar = avatar;

    const task = await prisma.onboarding.update({
      where: { id: req.params.id },
      data: updateData
    });
    return res.status(200).json({ success: true, data: task });
  } catch (err) { next(err); }
};

// DELETE /api/hr/onboarding/:id
const deleteOnboardingTask = async (req, res, next) => {
  try {
    await prisma.onboarding.delete({
      where: { id: req.params.id }
    });
    return res.status(200).json({ success: true, message: 'Onboarding task deleted successfully.' });
  } catch (err) { next(err); }
};

// POST /api/hr/onboarding/:id/remind-manager
const remindManager = async (req, res, next) => {
  try {
    const task = await prisma.onboarding.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    
    await sendEmail({
      to: 'manager@hcmportal.local',
      subject: `Onboarding Reminder: ${task.name}`,
      text: `Hello ${task.manager || 'Manager'},\n\nPlease remember to complete the onboarding steps for ${task.name} joining as ${task.role}.\n\nThanks,\nHR Team`
    });
    
    return res.status(200).json({ success: true, message: 'Manager reminded' });
  } catch (err) { next(err); }
};

// PATCH /api/hr/onboarding/:id/compliance
const updateOnboardingCompliance = async (req, res, next) => {
  try {
    const { backgroundCheckStatus, backgroundCheck, complianceNotes, documents, i9Form } = req.body;
    const existing = await prisma.onboarding.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Onboarding record not found.' });
    }

    let parsed = {};
    try {
      parsed = existing.preOnboardingData ? JSON.parse(existing.preOnboardingData) : {};
    } catch { parsed = {}; }

    if (backgroundCheck) {
      parsed.backgroundCheck = { ...(parsed.backgroundCheck || {}), ...backgroundCheck, updatedAt: new Date().toISOString() };
    }
    if (documents) {
      parsed.documents = { ...(parsed.documents || {}), ...documents };
    }
    if (i9Form) {
      parsed.i9Form = { ...(parsed.i9Form || {}), ...i9Form };
    }
    if (complianceNotes !== undefined) {
      parsed.complianceNotes = complianceNotes;
    }

    const updated = await prisma.onboarding.update({
      where: { id: existing.id },
      data: {
        ...(backgroundCheckStatus ? { backgroundCheckStatus } : {}),
        preOnboardingData: JSON.stringify(parsed)
      }
    });

    return res.status(200).json({ success: true, data: updated, message: 'Compliance & Background check updated.' });
  } catch (err) { next(err); }
};

// POST /api/hr/onboarding/send-welcome
const sendWelcomeEmailAll = async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!ids || !ids.length) return res.status(400).json({ success: false, message: 'No candidate IDs provided' });
    
    const tasks = await prisma.onboarding.findMany({ where: { id: { in: ids } } });
    const orgId = req.user?.organizationId || req.tenant?.id || null;
    const org = orgId ? await prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } }).catch(() => null) : null;
    const orgName = org?.name || 'HCM Cloud';
    
    let sent = 0;
    const failed = [];
    for (const task of tasks) {
      if (isDeliverableEmail(task.email)) {
        const setupPasswordUrl = await resolveOnboardingSetupUrl(task.email, orgId, orgName);
        const packetEmail = buildOnboardingPacketEmail({
          name: task.name,
          role: task.role,
          department: task.department,
          joiningDate: task.joiningDate,
          orgName,
          setupPasswordUrl,
        });
        const result = await sendEmail({
          to: task.email,
          ...packetEmail,
        });
        if (result.success) sent += 1;
        else failed.push({ id: task.id, email: task.email, error: result.error });
      } else {
        failed.push({ id: task.id, email: null, error: 'Candidate email is missing or invalid.' });
      }
    }
    
    return res.status(failed.length ? 207 : 200).json({
      success: failed.length === 0,
      data: { requested: ids.length, found: tasks.length, sent, failed },
      message: failed.length ? `${sent} welcome email(s) sent; ${failed.length} failed.` : `${sent} welcome email(s) sent.`
    });
  } catch (err) { next(err); }
};

// POST /api/hr/onboarding/:id/promote
const promoteCandidate = async (req, res, next) => {
  try {
    const { employeeId, departmentId, managerId, joiningDate } = req.body;
    if (!employeeId) {
      return res.status(400).json({ success: false, error: { message: 'Employee ID is required.' } });
    }

    const orgId = req.user?.organizationId || req.tenant?.id;
    const existingEmpId = await prisma.employeeProfile.findFirst({
      where: {
        employeeId,
        ...(orgId ? { organizationId: orgId } : {})
      }
    });
    if (existingEmpId) {
      return res.status(409).json({ success: false, error: { message: 'Employee ID is already in use.' } });
    }

    const { handleTransition, LifecycleEvents } = require('../services/workflowService');
    await handleTransition(LifecycleEvents.PROMOTED, {
      onboardingId: req.params.id,
      employeeId,
      departmentId,
      managerId,
      joiningDate
    });

    return res.status(200).json({ success: true, message: 'Candidate promoted to Employee successfully.' });
  } catch (err) { next(err); }
};

module.exports = {
  getJobs, createJob, updateJob, deleteJob,
  getApplications, createApplication, updateApplicationStatus, deleteApplication,
  trackCandidateProfile,
  getInterviews, scheduleInterview, updateInterview, deleteInterviewById, updateInterviewStatus, submitInterviewFeedback,
  getAllEmployees, onboardEmployee, deactivateEmployee,
  getAllLeaves,
  getAllTickets, createTicket, replyTicket, updateTicketStatus,
  getOffers, createOffer, updateOffer, deleteOffer,
  getOnboardingTasks, createOnboardingTask, updateOnboardingTask, deleteOnboardingTask,
  updateOnboardingCompliance,
  remindManager, sendWelcomeEmailAll,
  promoteCandidate,
  confirmEmployeeProbation, extendEmployeeProbation,
  initiateTermination, getExitsList, updateClearanceStatus, finalizeExit, triggerScheduledTerminationsSweep,
  reviewResignationHr,
  generateOfferLetterPdfBuffer
};
