/**
 * Outbound mail, over Resend's HTTP API.
 *
 * One call, no SDK. The service had exactly one dependency before this and
 * still does: a `fetch` against a documented endpoint is smaller than a
 * package, and the whole surface here is a single POST.
 *
 * What this file will not do is decide that a failure is unimportant. The
 * mailer it returns throws, loudly and with the provider's own reason
 * attached, and the caller decides what a failed send costs the response.
 */
import type { AccessLevel } from '@relic/format/private';
import type { BatchMailItem, Mailer } from './app.ts';

const ENDPOINT = 'https://api.resend.com/emails';
const BATCH_ENDPOINT = 'https://api.resend.com/emails/batch';
/**
 * Resend refuses a request with no `User-Agent` outright, with a 403 rather
 * than a validation error, which reads exactly like a bad key. Stated in their
 * API reference, and cheap to satisfy.
 */
const USER_AGENT = 'relic/1.0 (+https://relik.link)';

/** What Resend said when it refused, so a log line names the actual cause. */
export class MailRefusedError extends Error {
  constructor(
    readonly status: number,
    /** Resend's own error name, when the body carried one. */
    readonly code: string,
    detail: string
  ) {
    super(`resend refused with ${status} ${code}: ${detail}`);
  }
}

export interface ResendMailerOptions {
  readonly apiKey: string;
  /** `Name <address@domain>` or a bare address, on the verified domain. */
  readonly from: string;
  /** Injected so a test asserts the request without a network. */
  readonly fetch?: typeof globalThis.fetch;
  /** Injected so a test reads the warning instead of the console. */
  readonly log?: (message: string) => void;
}

export interface OutboundMail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly attachments?: readonly {
    filename: string;
    contentType: 'application/json';
    content: Uint8Array;
  }[];
}

export function signingNoticeMail(input: {
  kind: 'invite' | 'turn' | 'signed' | 'complete' | 'cancelled';
  private: boolean;
  title?: string;
  relicUrl: string;
  stopUrl: string;
  details?: string;
  certificate?: { filename: string; content: Uint8Array };
}): OutboundMail {
  const named =
    !input.private && input.title ? ` "${input.title}"` : ' a relik';
  const subject =
    input.kind === 'complete'
      ? `Everyone signed${named}`
      : input.kind === 'cancelled'
        ? `Signing request cancelled for${named}`
        : input.kind === 'signed'
          ? `A signature was added to${named}`
          : `It's your turn to sign${named}`;
  const detail =
    input.kind === 'complete'
      ? input.private
        ? 'Open it to download the signing certificate.'
        : "Proves: each listed passkey approved this exact version after agreeing to sign electronically, and the request came from the owner shown. Doesn't prove: who held the passkey, that the person is who the address suggests, or that the signature is legally binding. On a link relik a passkey is trusted from its first use with that address. Times come from each signer's device, checked by Relik to within 5 minutes."
      : input.kind === 'cancelled'
        ? 'The signing request was cancelled.'
        : input.kind === 'signed'
          ? 'A signer completed their part of the request.'
          : input.private
            ? 'Open the relik to review and sign it.'
            : "Open the link the owner sent. Relik never holds this relik's key, so this email can't include it.";
  const details = input.private ? '' : (input.details ?? '');
  const text = `${detail}${details ? `\n\n${details}` : ''}\n\n${input.relicUrl}\n\nStop notifications: ${input.stopUrl}`;
  const html = `<p>${escapeHtml(detail)}</p>${details ? `<p>${escapeHtml(details)}</p>` : ''}<p><a href="${escapeHtml(input.relicUrl)}">Open relik</a></p><p><a href="${escapeHtml(input.stopUrl)}">Stop notifications</a></p>`;
  return {
    subject,
    text,
    html,
    ...(input.certificate === undefined
      ? {}
      : {
          attachments: [
            {
              filename: input.certificate.filename,
              contentType: 'application/json' as const,
              content: input.certificate.content,
            },
          ],
        }),
  };
}

/**
 * The body of the sign-in mail.
 *
 * Plain text as well as HTML, deliberately. Resend will synthesize a text part
 * from the HTML if one is missing, and a synthesized part is a worse version of
 * the one sentence this message actually contains.
 *
 * The code and the link are the whole message. No branding, no marketing, nothing that reads
 * like a newsletter, because a message that looks like an announcement is a
 * message a spam filter treats like one.
 */
export function signInMail(link: string, code: string): OutboundMail {
  const subject = `${code} is your Relik sign-in code`;
  const text = [
    'Your Relik sign-in code:',
    '',
    code,
    '',
    'Type it on the page where you asked to sign in. It works only in the browser that asked for it.',
    '',
    'Or open this link to sign in instead:',
    '',
    link,
    '',
    'The code and the link are single use and expire shortly, and using either one spends both. Relik never asks you for this code, so do not give it to anyone. If you did not ask to sign in, nothing has happened and you can ignore this message.',
  ].join('\n');
  // Escaping matters even here: the link carries a token this service
  // generated, but it is still interpolated into markup, and a mail client is
  // a renderer like any other.
  const href = escapeHtml(link);
  const codeHtml = escapeHtml(code);
  const html = [
    '<p>Your Relik sign-in code:</p>',
    `<p style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:28px;font-weight:600;letter-spacing:6px;margin:16px 0">${codeHtml}</p>`,
    '<p>Type it on the page where you asked to sign in. It works only in the browser that asked for it.</p>',
    '<p>Or open this link to sign in instead:</p>',
    `<p><a href="${href}">${href}</a></p>`,
    '<p>The code and the link are single use and expire shortly, and using either one spends both. Relik never asks you for this code, so do not give it to anyone. If you did not ask to sign in, nothing has happened and you can ignore this message.</p>',
  ].join('');
  return { subject, text, html };
}

/**
 * Notification sent to a relic creator when a comment arrives.
 *
 * For the reliks that take comments the service holds ciphertext it cannot read and never holds the key, so this
 * message names the relic title and who commented, but cannot quote the comment
 * or provide a direct decryption link.
 */
export interface CommentNotificationMailOptions {
  readonly title: string | undefined;
  readonly commenter: string;
  readonly relicUrl?: string | undefined;
  readonly stopUrl?: string | undefined;
}

export function commentNotificationMail(
  titleOrOptions: string | undefined | CommentNotificationMailOptions,
  rawCommenter?: string,
  rawRelicUrl?: string,
  rawStopUrl?: string
): OutboundMail {
  let title: string | undefined;
  let commenter: string;
  let relicUrl: string | undefined;
  let stopUrl: string | undefined;

  if (typeof titleOrOptions === 'object' && titleOrOptions !== null) {
    title = titleOrOptions.title;
    commenter = titleOrOptions.commenter;
    relicUrl = titleOrOptions.relicUrl;
    stopUrl = titleOrOptions.stopUrl;
  } else {
    title = titleOrOptions;
    commenter = rawCommenter ?? '';
    relicUrl = rawRelicUrl;
    stopUrl = rawStopUrl;
  }

  const subject = title
    ? `New comment on "${title}"`
    : 'New comment on your relik';

  const text = [
    title
      ? `${commenter} left a comment on "${title}".`
      : `${commenter} left a comment on your relik.`,
    '',
    ...(relicUrl !== undefined
      ? [
          'Open the link you hold for this relik to read and answer the comment. If you have opened the relik in this browser before, this link works too:',
          relicUrl,
        ]
      : [
          'Open the link you hold for this relik to read and answer the comment.',
        ]),
    '',
    'Relik does not store the decryption key on its servers, so comments cannot be read from this email.',
    ...(stopUrl !== undefined
      ? ['', 'To stop emails about this relik, open:', stopUrl]
      : []),
  ].join('\n');

  const safeCommenter = escapeHtml(commenter);
  const safeTitle = title ? escapeHtml(title) : undefined;
  const safeRelicUrl = relicUrl ? escapeHtml(relicUrl) : undefined;
  const safeStopUrl = stopUrl ? escapeHtml(stopUrl) : undefined;

  const html = [
    `<p>${safeCommenter} left a comment on ${safeTitle ? `<strong>${safeTitle}</strong>` : 'your relik'}.</p>`,
    relicUrl !== undefined
      ? `<p>Open the link you hold for this relik to read and answer the comment. If you have opened the relik in this browser before, this link works too:</p><p><a href="${safeRelicUrl}">${safeRelicUrl}</a></p>`
      : '<p>Open the link you hold for this relik to read and answer the comment.</p>',
    '<p>Relik does not store the decryption key on its servers, so comments cannot be read from this email.</p>',
    stopUrl !== undefined
      ? `<p>To stop emails about this relik, open:</p><p><a href="${safeStopUrl}">${safeStopUrl}</a></p>`
      : '',
  ].join('');

  return {
    subject,
    text,
    html,
    headers:
      stopUrl !== undefined
        ? {
            'List-Unsubscribe': `<${stopUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          }
        : undefined,
  };
}

/**
 * Notification sent to a commenter when their comment is answered.
 */
export interface ReplyNotificationMailOptions {
  readonly title: string | undefined;
  readonly replier: string;
  readonly relicUrl?: string | undefined;
  readonly stopUrl?: string | undefined;
}

export function replyNotificationMail(
  titleOrOptions: string | undefined | ReplyNotificationMailOptions,
  rawReplier?: string,
  rawRelicUrl?: string,
  rawStopUrl?: string
): OutboundMail {
  let title: string | undefined;
  let replier: string;
  let relicUrl: string | undefined;
  let stopUrl: string | undefined;

  if (typeof titleOrOptions === 'object' && titleOrOptions !== null) {
    title = titleOrOptions.title;
    replier = titleOrOptions.replier;
    relicUrl = titleOrOptions.relicUrl;
    stopUrl = titleOrOptions.stopUrl;
  } else {
    title = titleOrOptions;
    replier = rawReplier ?? '';
    relicUrl = rawRelicUrl;
    stopUrl = rawStopUrl;
  }

  const subject = title
    ? `Your comment on "${title}" was answered`
    : 'Your comment on a relik was answered';

  const text = [
    title
      ? `${replier} answered your comment on "${title}".`
      : `${replier} answered your comment on a relik.`,
    '',
    ...(relicUrl !== undefined
      ? [
          'Open the link you hold for this relik to read the reply. If you have opened the relik in this browser before, this link works too:',
          relicUrl,
        ]
      : ['Open the link you hold for this relik to read the reply.']),
    '',
    'Relik does not store the decryption key on its servers, so comments cannot be read from this email.',
    ...(stopUrl !== undefined
      ? ['', 'To stop emails about this relik, open:', stopUrl]
      : []),
  ].join('\n');

  const safeReplier = escapeHtml(replier);
  const safeTitle = title ? escapeHtml(title) : undefined;
  const safeRelicUrl = relicUrl ? escapeHtml(relicUrl) : undefined;
  const safeStopUrl = stopUrl ? escapeHtml(stopUrl) : undefined;

  const html = [
    `<p>${safeReplier} answered your comment on ${safeTitle ? `<strong>${safeTitle}</strong>` : 'a relik'}.</p>`,
    relicUrl !== undefined
      ? `<p>Open the link you hold for this relik to read the reply. If you have opened the relik in this browser before, this link works too:</p><p><a href="${safeRelicUrl}">${safeRelicUrl}</a></p>`
      : '<p>Open the link you hold for this relik to read the reply.</p>',
    '<p>Relik does not store the decryption key on its servers, so comments cannot be read from this email.</p>',
    stopUrl !== undefined
      ? `<p>To stop emails about this relik, open:</p><p><a href="${safeStopUrl}">${safeStopUrl}</a></p>`
      : '',
  ].join('');

  return {
    subject,
    text,
    html,
    headers:
      stopUrl !== undefined
        ? {
            'List-Unsubscribe': `<${stopUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          }
        : undefined,
  };
}

/**
 * Notification sent to followers of a relic when someone leaves a comment.
 */
export interface CommentNoticeMailParams {
  readonly title: string | undefined;
  readonly commenter: string;
  readonly relicUrl: string;
  readonly stopUrl: string;
  readonly reason: 'commented' | 'shared' | 'owner';
  readonly sharedBy?: 'publisher' | 'reader' | undefined;
}

export function commentNoticeMail(p: CommentNoticeMailParams): OutboundMail {
  const subject = p.title
    ? `New comment on "${p.title}"`
    : 'New comment on a relik';

  let reasonText: string;
  if (p.reason === 'commented') {
    reasonText = 'you commented on this relik';
  } else if (p.reason === 'owner') {
    reasonText = 'you are its owner';
  } else if (p.sharedBy === 'reader') {
    reasonText = "someone with this relik's link shared it with you";
  } else {
    reasonText = 'the person who published this relik shared it with you';
  }

  const titleText = p.title ? `"${p.title}"` : 'a relik';
  const text = [
    `${p.commenter} left a comment on ${titleText}.`,
    '',
    'Open the link you were given for this relik to read the thread. If you have opened the relik in this browser before, this link works too:',
    p.relicUrl,
    '',
    'Relik never has the key that decrypts this relik, so this email cannot include it. If you no longer have your link, ask the person who shared it.',
    '',
    `You are getting this because ${reasonText}. To stop emails about this relik, open:`,
    p.stopUrl,
  ].join('\n');

  const safeCommenter = escapeHtml(p.commenter);
  const safeTitle = p.title ? `"${escapeHtml(p.title)}"` : 'a relik';
  const safeRelicUrl = escapeHtml(p.relicUrl);
  const safeStopUrl = escapeHtml(p.stopUrl);
  const html = [
    `<p>${safeCommenter} left a comment on ${safeTitle}.</p>`,
    '<p>Open the link you were given for this relik to read the thread. If you have opened the relik in this browser before, this link works too:</p>',
    `<p><a href="${safeRelicUrl}">${safeRelicUrl}</a></p>`,
    '<p>Relik never has the key that decrypts this relik, so this email cannot include it. If you no longer have your link, ask the person who shared it.</p>',
    `<p>You are getting this because ${escapeHtml(reasonText)}. To stop emails about this relik, open:</p>`,
    `<p><a href="${safeStopUrl}">${safeStopUrl}</a></p>`,
  ].join('');

  return {
    subject,
    text,
    html,
    headers: {
      'List-Unsubscribe': `<${p.stopUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

/**
 * Notification sent to followers of a relic when a new version is published.
 */
export function changeNoticeMail(p: {
  readonly title: string | undefined;
  readonly version: number;
  readonly relicUrl: string;
  readonly stopUrl: string;
  readonly reason:
    | 'commented'
    | 'shared'
    | 'shared_by_publisher'
    | 'shared_by_reader'
    | 'owner';
  readonly sharedBy?: 'publisher' | 'reader' | undefined;
}): OutboundMail {
  const subject = p.title
    ? `New version of "${p.title}"`
    : 'New version of a relik';

  let reasonText: string;
  if (p.reason === 'commented') {
    reasonText = 'you commented on this relik';
  } else if (p.reason === 'owner') {
    reasonText = 'you are its owner';
  } else if (p.sharedBy === 'reader' || p.reason === 'shared_by_reader') {
    reasonText = "someone with this relik's link shared it with you";
  } else {
    reasonText = 'the person who published this relik shared it with you';
  }

  const titleText = p.title ? `"${p.title}"` : 'A relik';
  const text = [
    `${titleText} has a new version: version ${p.version}.`,
    '',
    'Open the link you were given for this relik to read it. If you have opened the relik in this browser before, this link works too:',
    p.relicUrl,
    '',
    'Relik never has the key that decrypts this relik, so this email cannot include it. If you no longer have your link, ask the person who shared it.',
    '',
    `You are getting this because ${reasonText}. To stop emails about this relik, open:`,
    p.stopUrl,
  ].join('\n');

  const safeTitle = p.title ? `"${escapeHtml(p.title)}"` : 'A relik';
  const safeRelicUrl = escapeHtml(p.relicUrl);
  const safeStopUrl = escapeHtml(p.stopUrl);
  const html = [
    `<p>${safeTitle} has a new version: version ${p.version}.</p>`,
    '<p>Open the link you were given for this relik to read it. If you have opened the relik in this browser before, this link works too:</p>',
    `<p><a href="${safeRelicUrl}">${safeRelicUrl}</a></p>`,
    '<p>Relik never has the key that decrypts this relik, so this email cannot include it. If you no longer have your link, ask the person who shared it.</p>',
    `<p>You are getting this because ${escapeHtml(reasonText)}. To stop emails about this relik, open:</p>`,
    `<p><a href="${safeStopUrl}">${safeStopUrl}</a></p>`,
  ].join('');

  return {
    subject,
    text,
    html,
    headers: {
      'List-Unsubscribe': `<${p.stopUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function utcWhen(at: number): string {
  const d = new Date(at);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} at ${hh}:${mm} UTC`;
}

/** A notice that something new may act as an address: paragraphs, then where to remove it. */
function accessMail(
  subject: string,
  paragraphs: readonly string[],
  dashboardUrl: string
): OutboundMail {
  const lead = 'If it was not you, remove it here:';
  const text = [...paragraphs, `${lead} ${dashboardUrl}`].join('\n\n');
  const html =
    paragraphs.map((para) => `<p>${escapeHtml(para)}</p>`).join('') +
    `<p>${lead} <a href="${escapeHtml(dashboardUrl)}">${escapeHtml(dashboardUrl)}</a></p>`;
  return { subject, text, html, headers: undefined };
}

export function browserAuthorizedMail(p: {
  readonly address: string;
  readonly label: string;
  readonly at: number;
  /** How it was allowed, such as "a passkey". */
  readonly allowedBy: string;
  readonly dashboardUrl: string;
}): OutboundMail {
  return accessMail(
    'A browser was authorized for your address on Relik',
    [
      `The browser "${p.label}" was authorized for ${p.address} on ${utcWhen(p.at)}.`,
      'Until you remove it, it can do everything you can on Relik.',
      `Allowed by: ${p.allowedBy}.`,
      'If that was you, you can ignore this message.',
    ],
    p.dashboardUrl
  );
}

export function machineAuthorityMail(p: {
  readonly address: string;
  readonly label: string;
  readonly at: number;
  readonly allowedBy: string;
  readonly dashboardUrl: string;
}): OutboundMail {
  return accessMail(
    'A machine can now authorize browsers for your address on Relik',
    [
      `The machine "${p.label}" may authorize browsers for ${p.address} from ${utcWhen(p.at)}.`,
      'Until you take that away or revoke the machine, it can act as you on Relik.',
      `Allowed by: ${p.allowedBy}.`,
      'If that was you, you can ignore this message.',
    ],
    p.dashboardUrl
  );
}

export function passkeyAddedMail(p: {
  readonly address: string;
  readonly at: number;
  readonly first: boolean;
  readonly passkeys: number;
}): OutboundMail {
  const when = utcWhen(p.at);

  const subject = 'A passkey was added for your address on Relik';

  const countText =
    p.passkeys === 1
      ? 'This address has 1 passkey.'
      : `This address has ${p.passkeys} passkeys.`;

  const paragraphs: string[] = p.first
    ? [
        `A passkey was added for ${p.address} on ${when}.`,
        `It signs in to Relik as this address without a link, and it confirms decisions. ${countText}`,
        'If you added it, you can ignore this message.',
        'If you did not, whoever added it can read this mailbox, or used a browser that had just signed in with a link or code sent here. Relik has no way to remove a passkey.',
      ]
    : [
        `A passkey was added for ${p.address} on ${when}.`,
        `It signs in to Relik as this address without a link, and it confirms decisions. A passkey this address already had confirmed it. ${countText}`,
        'If you added it, you can ignore this message.',
        'If you did not, whoever added it could use a passkey this address already had. Relik has no way to remove a passkey.',
      ];

  const text = paragraphs.join('\n\n');
  const html = paragraphs.map((para) => `<p>${escapeHtml(para)}</p>`).join('');

  return {
    subject,
    text,
    html,
    headers: undefined,
  };
}

/**
 * Private relics send these four messages and no others. The activity and
 * grant notices name neither the relic's title nor anyone else's address, so a
 * mailbox learns that something happened and nothing about what it was (4.14,
 * verbatim copy). The access-request notice is the one exception: it names the
 * requester and gives their fingerprint, because the owner decides from it
 * (decision of 2026-11-24).
 */
export function accessRequestedMail(p: {
  readonly requesterAddress: string;
  /** The requester's fingerprint in display form (eight groups of four). */
  readonly fingerprint: string;
  readonly requestUrl: string;
}): OutboundMail {
  const paragraphs = [
    `${p.requesterAddress} asked for access to a relik you own on Relik.`,
    `Their fingerprint: ${p.fingerprint}`,
    `Review and grant: ${p.requestUrl}`,
    'Open the link, check the fingerprint on the page matches the one above, and grant access with your passkey or a browser you authorized.',
  ];
  return {
    subject: `${p.requesterAddress} asked for access to a relik`,
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.requestUrl]),
  };
}

export function accessGrantedMail(p: {
  readonly relicUrl: string;
}): OutboundMail {
  const paragraphs = [
    'You can now open a relik on Relik.',
    `Open it: ${p.relicUrl}`,
    "You'll confirm with your passkey.",
  ];
  return {
    subject: 'You have access to a relik',
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.relicUrl]),
  };
}

export function directShareMail(p: {
  readonly ownerAddress: string;
  readonly fingerprint: string;
  readonly relicUrl: string;
}): OutboundMail {
  const paragraphs = [
    `${p.ownerAddress} shared a private relik with you.`,
    `Your fingerprint: ${p.fingerprint}`,
    `Open it: ${p.relicUrl}`,
    "You'll confirm with your passkey.",
    `If you don't know ${p.ownerAddress}, ignore this email.`,
  ];
  return {
    subject: `${p.ownerAddress} shared a relik with you`,
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.relicUrl]),
  };
}

function utcDay(at: number): string {
  const d = new Date(at);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** What a link lets its holder do, by the level it was made or set to. */
const LINK_ALLOWS: Readonly<Record<AccessLevel, string>> = {
  view: 'You can read it.',
  comment: 'You can read it and comment.',
  edit: 'You can read it, comment and upload new versions.',
};

/**
 * A share link the owner had Relik send. This and `invitationMail` are the only
 * messages that carry a link's secret, and nothing in them is the owner's to
 * word.
 */
export function shareLinkMail(p: {
  readonly ownerAddress: string;
  readonly level: AccessLevel;
  readonly url: string;
  readonly expiresAt: number | undefined;
}): OutboundMail {
  const paragraphs = [
    `${p.ownerAddress} shared a private relik with you. ${LINK_ALLOWS[p.level]}`,
    `Open it: ${p.url}`,
    `Anyone with this link can open the relik, so don't forward it.${p.expiresAt === undefined ? '' : ` It works until ${utcDay(p.expiresAt)}.`}`,
    `If you don't know ${p.ownerAddress}, ignore this email.`,
  ];
  return {
    subject: `${p.ownerAddress} shared a relik with you`,
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.url]),
  };
}

/** An invitation the owner had Relik send, to the address it names. */
export function invitationMail(p: {
  readonly ownerAddress: string;
  readonly url: string;
  /** When the invitation stops opening, in milliseconds. Shown as a UTC day. */
  readonly expiresAt: number;
}): OutboundMail {
  const paragraphs = [
    `${p.ownerAddress} invited you to open a private relik on Relik.`,
    `Open it: ${p.url}`,
    `You'll confirm this address, then set up a passkey to keep access. The link holds a key, so don't forward it. It works until ${utcDay(p.expiresAt)}.`,
    `If you don't know ${p.ownerAddress}, ignore this email.`,
  ];
  return {
    subject: `${p.ownerAddress} invited you to a relik`,
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.url]),
  };
}

export function inviteClaimedMail(p: {
  readonly address: string;
  readonly accessUrl: string;
}): OutboundMail {
  const paragraphs = [
    `${p.address} accepted your invitation to a relik on Relik. They can open the versions you invited them to.`,
    `To let them open later versions too, confirm in Access: ${p.accessUrl}`,
  ];
  return {
    subject: `${p.address} accepted your invitation`,
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.accessUrl]),
  };
}

export function privateActivityMail(p: {
  readonly relicUrl: string;
  readonly stopUrl: string;
}): OutboundMail {
  const paragraphs = [
    "There's new activity on a relik you follow on Relik.",
    p.relicUrl,
    `Stop these emails: ${p.stopUrl}`,
  ];
  return {
    subject: 'Activity on a relik',
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, [p.relicUrl, p.stopUrl]),
    headers: {
      'List-Unsubscribe': `<${p.stopUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

export function identityReplacedMail(p: {
  readonly address: string;
  readonly at: number;
}): OutboundMail {
  const d = new Date(p.at);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const when = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} at ${hh}:${mm} UTC`;
  const paragraphs = [
    `A new private-share key was set up for ${p.address} on Relik at ${when}.`,
    "Reliks shared with your old key can't be opened with the new one until each owner shares them again.",
    "If this wasn't you, someone can read mail sent to this address. Secure your mailbox.",
  ];
  return {
    subject: 'Your Relik private-share key was replaced',
    text: paragraphs.join('\n\n'),
    html: htmlParagraphs(paragraphs, []),
  };
}

/** Paragraphs, each escaped. A URL in `links` is also rendered as a link. */
function htmlParagraphs(
  paragraphs: readonly string[],
  links: readonly string[]
): string {
  return paragraphs
    .map((para) => {
      const link = links.find((url) => para.includes(url));
      if (link === undefined) return `<p>${escapeHtml(para)}</p>`;
      const [before, after] = para.split(link);
      const href = escapeHtml(link);
      return `<p>${escapeHtml(before ?? '')}<a href="${href}">${href}</a>${escapeHtml(after ?? '')}</p>`;
    })
    .join('');
}
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The quota Resend reports on every accepted send.
 *
 * This exists because of a failure found live: a probe send returned 200 with
 * an id and `x-resend-daily-quota: 0`. On the free tier the daily allowance is
 * a hard stop that PAUSES sending rather than refusing it, so at zero a
 * sign-in link is accepted, never delivered, and nothing in the response says
 * so. A 200 is a 200. These headers are the only warning there is.
 */
export const QUOTA_WARN_AT = 10;

/** What the headers said, and whether it is worth saying out loud. */
export function quotaWarning(
  headers: Pick<Headers, 'get'>
): string | undefined {
  const read = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw === null) return undefined;
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : undefined;
  };

  const daily = read('x-resend-daily-quota');
  const monthly = read('x-resend-monthly-quota');
  const left = [
    ...(daily !== undefined && daily <= QUOTA_WARN_AT
      ? [`daily ${daily}`]
      : []),
    ...(monthly !== undefined && monthly <= QUOTA_WARN_AT
      ? [`monthly ${monthly}`]
      : []),
  ];
  if (left.length === 0) return undefined;

  return daily === 0 || monthly === 0
    ? `relic: Resend quota is spent (${left.join(', ')} remaining). Sends ` +
        'are accepted and paused, so sign-in links will not arrive until it ' +
        'resets.'
    : `relic: Resend quota is nearly spent (${left.join(', ')} remaining). ` +
        'At zero, sends are accepted and paused rather than refused.';
}

/**
 * A mailer that actually sends.
 *
 * Resend answering 200 means Resend accepted the message, not that it arrived.
 * That distinction is real and this code cannot close it: what it can do is
 * refuse to report an acceptance it did not get.
 */
export function resendMailer(options: ResendMailerOptions): Mailer {
  const call = options.fetch ?? globalThis.fetch;

  async function post(to: string, mail: OutboundMail): Promise<void> {
    const response = await call(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.apiKey}`,
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({
        from: options.from,
        to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        ...(mail.headers !== undefined ? { headers: mail.headers } : {}),
        ...(mail.attachments === undefined
          ? {}
          : {
              attachments: mail.attachments.map((item) => ({
                filename: item.filename,
                content_type: item.contentType,
                content: Buffer.from(item.content).toString('base64'),
              })),
            }),
      }),
    });

    if (response.ok) {
      // An accepted send is not a delivered one, and this is the only place
      // the difference is visible before a reader reports it.
      const warning = quotaWarning(response.headers);
      if (warning !== undefined) (options.log ?? console.error)(warning);
      return;
    }

    // The body is the only place the reason lives. A status alone cannot
    // tell an unverified domain from a suspended key, and those are
    // different jobs for whoever reads the log.
    let code = 'unknown';
    let detail = '';
    try {
      const body = (await response.json()) as Record<string, unknown>;
      if (typeof body['name'] === 'string') code = body['name'];
      else if (typeof body['code'] === 'string') code = body['code'];
      if (typeof body['message'] === 'string') detail = body['message'];
    } catch {
      // A refusal with an unreadable body is still a refusal, and the status
      // is worth more than nothing.
    }
    throw new MailRefusedError(response.status, code, detail);
  }

  // Resend batch endpoint: https://resend.com/docs/api-reference/emails/send-batch-emails
  // Up to 100 emails per call, supporting per-email custom headers (List-Unsubscribe).
  async function postBatch(items: readonly BatchMailItem[]): Promise<void> {
    if (items.length === 0) return;
    if (items.some((item) => item.mail.attachments !== undefined))
      throw new Error('attachments require sendMail');
    const MAX_BATCH = 100;
    for (let i = 0; i < items.length; i += MAX_BATCH) {
      const slice = items.slice(i, i + MAX_BATCH);
      const payload = slice.map((item) => ({
        from: options.from,
        to: [item.email],
        subject: item.mail.subject,
        text: item.mail.text,
        html: item.mail.html,
        ...(item.mail.headers !== undefined
          ? { headers: item.mail.headers }
          : {}),
      }));

      const response = await call(BATCH_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(payload),
      });

      if (response.ok) {
        const warning = quotaWarning(response.headers);
        if (warning !== undefined) (options.log ?? console.error)(warning);
        continue;
      }

      let code = 'unknown';
      let detail = '';
      try {
        const body = (await response.json()) as Record<string, unknown>;
        if (typeof body['name'] === 'string') code = body['name'];
        else if (typeof body['code'] === 'string') code = body['code'];
        if (typeof body['message'] === 'string') detail = body['message'];
      } catch {
        // A refusal with an unreadable body is still a refusal.
      }
      throw new MailRefusedError(response.status, code, detail);
    }
  }

  return {
    async send(email: string, link: string, code?: string): Promise<void> {
      // A sign-in mail with no code would be a message that names a code it
      // does not carry, so refuse it rather than invent one. The only caller
      // without a code is the notification fallback for mailers that lack
      // `sendMail`, which this mailer has.
      if (code === undefined) {
        throw new Error('sign-in mail needs the code that was stored for it');
      }
      return post(email, signInMail(link, code));
    },
    async sendMail(email: string, mail: OutboundMail): Promise<void> {
      return post(email, mail);
    },
    async sendBatch(items: readonly BatchMailItem[]): Promise<void> {
      return postBatch(items);
    },
  };
}

/**
 * The mailer the deployment gets, or nothing, said out loud.
 *
 * `NULL_MAILER` exists so a deployment without mail cannot leak addresses to a
 * half-built integration. Its comment claimed the resulting failure was loud.
 * It was not: the sign-in endpoint answers 202 whether or not anything was
 * sent, on purpose, so an unconfigured deployment looks exactly like a working
 * one from the outside. This is the line that makes it loud, on the inside.
 */
export function mailerFromEnv(
  env: Record<string, string | undefined>,
  log: (message: string) => void = console.error
): Mailer | undefined {
  const apiKey = env['RELIC_RESEND_API_KEY'];
  const from = env['RELIC_MAIL_FROM'];
  if (
    apiKey !== undefined &&
    apiKey.length > 0 &&
    from !== undefined &&
    from.length > 0
  ) {
    return resendMailer({ apiKey, from });
  }

  const missing = [
    ...(apiKey === undefined || apiKey.length === 0
      ? ['RELIC_RESEND_API_KEY']
      : []),
    ...(from === undefined || from.length === 0 ? ['RELIC_MAIL_FROM'] : []),
  ];
  log(
    `relic: mail is not configured (${missing.join(', ')} unset). ` +
      'Sign-in links will not be sent, and the request endpoint will still ' +
      'answer 202, so nobody can complete a comment.'
  );
  return undefined;
}
