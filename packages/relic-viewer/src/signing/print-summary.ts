export interface SigningPrintSummary {
  readonly version: number;
  readonly ciphertextSha256: string;
  readonly member: string | null;
  readonly signers: readonly {
    readonly email: string;
    readonly state: 'signed' | 'withheld' | 'unverified' | 'unsigned';
    readonly signedAt?: number;
  }[];
}

const encoder = new TextEncoder();
const CONTROL_OR_BIDI = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Check the entire print-frame message before using any of its text. */
export function isSigningPrintSummary(
  value: unknown
): value is SigningPrintSummary {
  if (
    !record(value) ||
    Object.keys(value).length !== 4 ||
    !Object.keys(value).every(
      (key) =>
        key === 'version' ||
        key === 'ciphertextSha256' ||
        key === 'member' ||
        key === 'signers'
    ) ||
    !Number.isSafeInteger(value['version']) ||
    (value['version'] as number) < 1 ||
    typeof value['ciphertextSha256'] !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value['ciphertextSha256']) ||
    (value['member'] !== null &&
      (typeof value['member'] !== 'string' ||
        value['member'].length === 0 ||
        encoder.encode(value['member']).length > 1_024 ||
        CONTROL_OR_BIDI.test(value['member']))) ||
    !Array.isArray(value['signers']) ||
    value['signers'].length < 1 ||
    value['signers'].length > 20
  )
    return false;

  for (const signer of value['signers'] as unknown[]) {
    if (!record(signer)) return false;
    const keys = Object.keys(signer);
    if (
      !keys.every(
        (key) => key === 'email' || key === 'state' || key === 'signedAt'
      ) ||
      !keys.includes('email') ||
      !keys.includes('state') ||
      typeof signer['email'] !== 'string' ||
      signer['email'].length === 0 ||
      encoder.encode(signer['email']).length > 320 ||
      CONTROL_OR_BIDI.test(signer['email'])
    )
      return false;
    const state = signer['state'];
    if (
      state !== 'signed' &&
      state !== 'withheld' &&
      state !== 'unverified' &&
      state !== 'unsigned'
    )
      return false;
    if (keys.includes('signedAt')) {
      const signedAt = signer['signedAt'];
      if (
        (state !== 'signed' && state !== 'withheld') ||
        typeof signedAt !== 'number' ||
        !Number.isSafeInteger(signedAt) ||
        signedAt < 0 ||
        signedAt > 253_402_300_799_999
      )
        return false;
    }
  }
  return true;
}

/** Format the timestamp in the verified signature, not the server receipt. */
export function formatSignedAt(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function label(state: SigningPrintSummary['signers'][number]['state']): string {
  switch (state) {
    case 'signed':
      return 'Signed';
    case 'withheld':
      return 'Signed (receipt withheld)';
    case 'unverified':
      return 'Signature unverified';
    case 'unsigned':
      return 'Not signed';
  }
}

/** Create trusted summary chrome without interpreting any field as markup. */
export function renderSigningPrintSummary(
  doc: Document,
  summary: SigningPrintSummary
): HTMLElement {
  const page = doc.createElement('section');
  page.className = 'print-pdf-summary';
  const title = doc.createElement('h1');
  title.textContent = 'Signatures';
  const detail = doc.createElement('p');
  detail.textContent = `Version ${summary.version} · ${summary.ciphertextSha256}`;
  page.append(title, detail);
  if (summary.member !== null) {
    const member = doc.createElement('p');
    member.textContent = `File: ${summary.member}`;
    page.appendChild(member);
  }
  const list = doc.createElement('ul');
  for (const signer of summary.signers) {
    const row = doc.createElement('li');
    const email = doc.createElement('strong');
    email.textContent = signer.email;
    const status = doc.createElement('span');
    const at =
      signer.signedAt === undefined
        ? ''
        : ` · ${formatSignedAt(signer.signedAt)}`;
    status.textContent = `${label(signer.state)}${at}`;
    row.append(email, status);
    list.appendChild(row);
  }
  page.appendChild(list);
  return page;
}
