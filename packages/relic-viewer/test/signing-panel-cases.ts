import {
  encodeBase64url,
  SIGN_CONSENT_BROWSER_ID,
  SIGN_CONSENT_ID,
  type SigningRequestStatement,
} from '@relic/format/private';
import {
  SIGN_CONSENT_BROWSER_TEXT,
  SIGN_CONSENT_TEXT,
  openSignatureMark,
  signingRequestSha256,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  buildCertificate,
  CONTENT,
  ORIGIN,
} from '../../relic-format/test/support/signing-builder.ts';
import type { RelicContent } from '../src/content.ts';
import { openSigningCertificate } from '../src/signing/certificate.ts';
import { openSignerPanel } from '../src/signing/panel.ts';
import { openSigningStatus } from '../src/signing/status.ts';
import type { ViewerDeps } from '../src/viewer.ts';

/** What the pages say about a signature an authorized browser made. */
async function evidenceViewCases(): Promise<void> {
  for (const access of ['public', 'private'] as const) {
    const built = await buildCertificate({
      access,
      signers: 1,
      browserSigners: [0],
    });
    const view = await openSigningCertificate({
      deps: {
        serviceOrigin: ORIGIN,
        fetch: async () => Response.json(built.cert),
      } as unknown as ViewerDeps,
      relicId: built.cert['relic_id'] as string,
      requestId: 'request',
      signingKey: built.signingKey,
      content: {
        size: CONTENT.length,
        read: async (start: number, end: number) => CONTENT.slice(start, end),
      } as unknown as RelicContent,
      trustedOwnerIdentityId: built.owner.identityId,
    });
    const text = view.textContent ?? '';
    const verified = text.includes('Verified in this browser');
    const unchecked =
      text.includes('address of a browser signer has not been') &&
      text.includes('authorized browser, address not verified');
    if (access === 'public' ? verified || !unchecked : !verified || unchecked)
      throw new Error(`Wrong ${access} certificate view: ${text}`);
    view.remove();
  }

  const panel = openSigningStatus({
    deps: {} as ViewerDeps,
    relicId: 'relic',
    request: {
      version: 1,
      status: 'complete',
      owner: { identity: { email: 'owner@example.com' } },
      signers: [true, false].map((browser, index) => ({
        index,
        email: `signer${index}@example.com`,
        status: 'signed',
        served_at: null,
        opened_at: null,
        signature: {
          statement: { at: Date.UTC(2026, 11, 31, 14, 5) },
          ...(browser ? { browser: {} } : {}),
        },
      })),
    } as unknown as SigningRequestJSON,
    private: true,
    owner: true,
    verifiedSignatures: new Set([0, 1]),
    placement: 'here',
    layoutMember: null,
    onCertificate: () => {},
    onChanged: () => {},
  });
  const signed = [...panel.querySelectorAll('.receipt-row')].map(
    (row) => row.lastElementChild?.textContent
  );
  if (
    signed[0] !== '14:05 UTC, authorized browser' ||
    signed[1] !== '14:05 UTC, passkey'
  )
    throw new Error(`Wrong Signed cells: ${JSON.stringify(signed)}`);
  if (panel.textContent?.includes('only that passkey'))
    throw new Error('The legend still says only a passkey opens the version');
  panel.remove();
}

export async function signerCases(): Promise<void> {
  const relicId = '7k2m9qxah3tb0p4dvw8cr1nezf';
  const requestId = encodeBase64url(new Uint8Array(16).fill(4));
  const statement: SigningRequestStatement = {
    at: Date.now(),
    ciphertext_sha256: 'a'.repeat(64),
    consent: SIGN_CONSENT_ID,
    content_mac: 'b'.repeat(64),
    layout_sha256: 'c'.repeat(64),
    order: 'parallel' as const,
    owner_identity_id: 'd'.repeat(64),
    relic_id: relicId,
    request_id: requestId,
    require_opened: false,
    signer_id: 'd'.repeat(64),
    signers: [{ email: 'ana@example.test', identity_id: null }],
    version: 1,
  };
  const request = { request: { statement } } as unknown as SigningRequestJSON;
  let badDigest = false;
  let insideClick = false;
  let calledSynchronously = false;
  let optionCalls = 0;
  let submitCredential = false;
  let submittedMark = '';
  const deps = {
    serviceOrigin: location.origin,
    credentials: {
      get: () => {
        calledSynchronously = insideClick;
        if (!submitCredential) return Promise.resolve(null);
        const bytes = new Uint8Array([1]).buffer;
        return Promise.resolve({
          id: 'AQ',
          rawId: bytes,
          type: 'public-key',
          response: {
            clientDataJSON: bytes,
            authenticatorData: bytes,
            signature: bytes,
            userHandle: null,
          },
        } as unknown as Credential);
      },
    },
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/signing/signatures')) {
        if (typeof init?.body !== 'string')
          throw new Error('Missing signature body');
        const body: unknown = JSON.parse(init.body);
        if (
          body === null ||
          typeof body !== 'object' ||
          !('mark_ciphertext' in body) ||
          typeof body.mark_ciphertext !== 'string'
        )
          throw new Error('Missing encrypted signature mark');
        submittedMark = body.mark_ciphertext;
        return Response.json({});
      }
      optionCalls++;
      return Response.json({
        nonce: encodeBase64url(new Uint8Array(32)),
        expires_at: new Date(Date.now() + 300000).toISOString(),
        public_key: {
          rpId: location.hostname,
          timeout: 300000,
          userVerification: 'required',
          allowCredentials: [],
        },
        request_id: requestId,
        version: 1,
        version_digest: badDigest
          ? 'e'.repeat(64)
          : statement.ciphertext_sha256,
        content_mac: statement.content_mac,
        request_sha256: signingRequestSha256(statement),
        signer_index: 0,
        signer_identity_id: null,
        opened_receipt_sha256: null,
        consent: { id: SIGN_CONSENT_ID, text: SIGN_CONSENT_TEXT },
      });
    },
  } as unknown as ViewerDeps;
  const panel = openSignerPanel({
    deps,
    relicId,
    request,
    signerIndex: 0,
    signingKey: new Uint8Array(32),
    onSigned: () => {},
  });
  const name = panel.querySelector<HTMLInputElement>(
    'input[autocomplete="name"]'
  )!;
  const consent = panel.querySelector<HTMLInputElement>(
    'input[type="checkbox"]'
  )!;
  const button = panel.querySelector<HTMLButtonElement>('button.btn.primary')!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  const untilStatus = (text: string): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    if (status.textContent === text) resolve();
    else {
      const observer = new MutationObserver(() => {
        if (status.textContent === text) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(status, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
    return promise;
  };
  name.value = 'Ana Ruiz';
  name.dispatchEvent(new Event('input'));
  if (!button.disabled) throw new Error('Sign enabled without consent');
  consent.checked = true;
  consent.dispatchEvent(new Event('change'));
  await untilStatus('Your passkey confirms it.');
  if (button.disabled)
    throw new Error('Sign did not enable after valid preparation');
  const calls = optionCalls;
  for (const text of ['A', 'An', 'Ana', 'Ana R', 'Ana Ru', 'Ana Ruiz']) {
    name.value = text;
    name.dispatchEvent(new Event('input'));
  }
  await untilStatus('Your passkey confirms it.');
  if (optionCalls !== calls)
    throw new Error(`Typing asked for ${optionCalls - calls} nonces`);
  const tabs = [...panel.querySelectorAll<HTMLButtonElement>('.seg button')];
  tabs.find((entry) => entry.textContent === 'Draw')!.click();
  if (!button.disabled) throw new Error('An empty drawn mark enabled Sign');
  const canvas = panel.querySelector<HTMLCanvasElement>('canvas')!;
  // Synthetic pointer events have no active browser pointer to capture.
  canvas.setPointerCapture = () => {};
  const box = canvas.getBoundingClientRect();
  if (box.width === 0 || box.height === 0)
    throw new Error('The drawing pad has no size');
  const at = (type: string, fraction: number): void => {
    canvas.dispatchEvent(
      new PointerEvent(type, {
        pointerId: 1,
        bubbles: true,
        clientX: box.left + box.width * fraction,
        clientY: box.top + box.height * (0.2 + 0.6 * fraction),
      })
    );
  };
  at('pointerdown', 0.1);
  for (let step = 1; step <= 60; step++) at('pointermove', 0.1 + step / 80);
  at('pointerup', 0.9);
  const pixels = canvas
    .getContext('2d')
    ?.getImageData(0, 0, canvas.width, canvas.height).data;
  if (!pixels || !pixels.some((value, index) => index % 4 === 3 && value > 0))
    throw new Error('The drawn mark produced no visible canvas pixels');
  await untilStatus('Your passkey confirms it.');
  if (button.disabled) throw new Error('A drawn mark did not enable Sign');
  if (optionCalls !== calls)
    throw new Error(`Drawing asked for ${optionCalls - calls} nonces`);
  at('pointerdown', 0.3);
  if (!button.disabled) throw new Error('Sign stayed enabled during drawing');
  at('pointermove', 0.4);
  at('pointerup', 0.4);
  await untilStatus('Your passkey confirms it.');
  submitCredential = true;
  insideClick = true;
  button.click();
  insideClick = false;
  await untilStatus('You signed.');
  const mark = await openSignatureMark({
    signingKey: new Uint8Array(32),
    relicId,
    version: 1,
    ciphertext: submittedMark,
  });
  if (
    mark.name !== 'Ana Ruiz' ||
    mark.strokes?.length !== 2 ||
    mark.strokes[0]?.[0] !== 0.1 ||
    mark.strokes[0]?.[1] !== 0.26 ||
    mark.strokes[0]?.at(-2) !== 0.85 ||
    mark.strokes[0]?.at(-1) !== 0.71 ||
    mark.strokes[1]?.[0] !== 0.3 ||
    mark.strokes[1]?.[1] !== 0.38
  )
    throw new Error(
      `The signed mark has the wrong position: ${JSON.stringify(mark)}`
    );
  if (optionCalls !== calls)
    throw new Error(`Signing asked for ${optionCalls - calls} nonces`);
  submitCredential = false;
  tabs.find((entry) => entry.textContent === 'Type')!.click();
  await untilStatus('Your passkey confirms it.');
  insideClick = true;
  button.click();
  insideClick = false;
  if (!calledSynchronously)
    throw new Error('Passkey call did not start synchronously');
  badDigest = true;
  name.value = 'Ana R';
  name.dispatchEvent(new Event('input'));
  await untilStatus('The signing request changed. Reload this relik.');
  if (!button.disabled) throw new Error('A mismatched digest enabled Sign');
  panel.remove();
  let createCalledSynchronously = false;
  const noPasskeyDeps = {
    ...deps,
    credentials: {
      create: () => {
        createCalledSynchronously = insideClick;
        return Promise.resolve(null);
      },
    },
    fetch: async (url: string) => {
      if (url.endsWith('/api/auth/passkeys/options')) {
        return Response.json({
          mode: 'create',
          public_key: {
            challenge: encodeBase64url(new Uint8Array(32)),
            rp: { id: location.hostname, name: 'Relik' },
            user: {
              id: requestId,
              name: 'ana@example.test',
              displayName: 'Ana',
            },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          },
        });
      }
      return Response.json({ code: 'passkey_required' }, { status: 409 });
    },
  } as unknown as ViewerDeps;
  const setupPanel = openSignerPanel({
    deps: noPasskeyDeps,
    relicId,
    request,
    signerIndex: 0,
    signingKey: new Uint8Array(32),
    onSigned: () => {},
  });
  const setupName = setupPanel.querySelector<HTMLInputElement>(
    'input[autocomplete="name"]'
  )!;
  const setupConsent = setupPanel.querySelector<HTMLInputElement>(
    'input[type="checkbox"]'
  )!;
  const create = [
    ...setupPanel.querySelectorAll<HTMLButtonElement>('button'),
  ].find((entry) => entry.textContent === 'Create passkey')!;
  const ready = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (!create.hidden) {
      observer.disconnect();
      ready.resolve();
    }
  });
  observer.observe(create, { attributes: true, attributeFilter: ['hidden'] });
  setupName.value = 'Ana Ruiz';
  setupName.dispatchEvent(new Event('input'));
  setupConsent.checked = true;
  setupConsent.dispatchEvent(new Event('change'));
  await ready.promise;
  insideClick = true;
  create.click();
  insideClick = false;
  if (!createCalledSynchronously)
    throw new Error('Passkey creation did not start synchronously');
  setupPanel.remove();
  for (const [placement, expected] of [
    ['elsewhere', 'Boxes in contracts/lease.pdf'],
    ['none', 'Signature block after the document'],
  ] as const) {
    const locationPanel = openSignerPanel({
      deps,
      relicId,
      request,
      signerIndex: 0,
      signingKey: new Uint8Array(32),
      placement,
      folder: { name: 'Lease packet', count: 2 },
      layout:
        placement === 'elsewhere'
          ? {
              v: 2,
              member: 'contracts/lease.pdf',
              boxes: [
                {
                  signer: 0,
                  page: 1,
                  rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
                },
              ],
            }
          : {
              v: 1,
              boxes: [
                {
                  signer: 0,
                  page: 1,
                  rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
                },
              ],
            },
      onSigned: () => {},
    });
    if (
      !locationPanel
        .querySelector('.signing-summary')
        ?.textContent?.includes(expected)
    )
      throw new Error(`Wrong signing location for ${placement}`);
    if (
      !locationPanel.textContent?.includes('complete folder "Lease packet"') ||
      !locationPanel.textContent?.includes('including all 2 files')
    )
      throw new Error(`Folder scope was omitted for ${placement}`);
    locationPanel.remove();
  }
  badDigest = false;
  let positionIsValid = true;
  let credentialCalls = 0;
  let submitted = 0;
  const credential = Promise.withResolvers<Credential | null>();
  const guardedDeps = {
    ...deps,
    credentials: {
      get: () => {
        credentialCalls++;
        return credential.promise;
      },
    },
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/signatures')) submitted++;
      return deps.fetch(url, init);
    },
  } as unknown as ViewerDeps;
  const guarded = openSignerPanel({
    deps: guardedDeps,
    relicId,
    request,
    signerIndex: 0,
    signingKey: new Uint8Array(32),
    placement: 'here',
    folder: { name: 'Lease packet', count: 2 },
    layout: {
      v: 2,
      member: 'contracts/lease.docx',
      boxes: [
        {
          signer: 0,
          page: 1,
          rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
          anchor: { block: 0, offset: 0, sha256: 'a'.repeat(64) },
        },
      ],
    },
    position: { pages: [2], valid: () => positionIsValid },
    onSigned: () => {},
  });
  if (
    !guarded.querySelector('.signing-summary')?.textContent?.includes('pages 2')
  )
    throw new Error('Approval did not show the resolved DOCX page');
  const guardedName = guarded.querySelector<HTMLInputElement>(
    'input[autocomplete="name"]'
  )!;
  const guardedConsent = guarded.querySelector<HTMLInputElement>(
    'input[type="checkbox"]'
  )!;
  const guardedSign =
    guarded.querySelector<HTMLButtonElement>('button.btn.primary')!;
  const guardedStatus = guarded.querySelector<HTMLElement>('[role="status"]')!;
  const waitGuarded = (text: string): Promise<void> => {
    const result = Promise.withResolvers<void>();
    const observer = new MutationObserver(() => {
      if (guardedStatus.textContent?.includes(text)) {
        observer.disconnect();
        result.resolve();
      }
    });
    if (guardedStatus.textContent?.includes(text)) result.resolve();
    else observer.observe(guardedStatus, { childList: true, subtree: true });
    return result.promise;
  };
  guardedName.value = 'Ana Ruiz';
  guardedName.dispatchEvent(new Event('input'));
  guardedConsent.checked = true;
  guardedConsent.dispatchEvent(new Event('change'));
  await waitGuarded('Your passkey confirms it.');
  positionIsValid = false;
  guardedSign.click();
  if (credentialCalls !== 0 || !guardedSign.disabled)
    throw new Error('Unconfirmed position opened a passkey');
  positionIsValid = true;
  guardedName.dispatchEvent(new Event('input'));
  if (credentialCalls !== 0 || !guardedSign.disabled)
    throw new Error('Restored position reused a stale approval panel');
  guarded.remove();
  const pendingPanel = openSignerPanel({
    deps: guardedDeps,
    relicId,
    request,
    signerIndex: 0,
    signingKey: new Uint8Array(32),
    position: { pages: [2], valid: () => positionIsValid },
    onSigned: () => {},
  });
  const pendingName = pendingPanel.querySelector<HTMLInputElement>(
    'input[autocomplete="name"]'
  )!;
  const pendingConsent = pendingPanel.querySelector<HTMLInputElement>(
    'input[type="checkbox"]'
  )!;
  const pendingSign =
    pendingPanel.querySelector<HTMLButtonElement>('button.btn.primary')!;
  const pendingReady = Promise.withResolvers<void>();
  const pendingObserver = new MutationObserver(() => {
    if (!pendingSign.disabled) {
      pendingObserver.disconnect();
      pendingReady.resolve();
    }
  });
  pendingObserver.observe(pendingSign, {
    attributes: true,
    attributeFilter: ['disabled'],
  });
  pendingName.value = 'Ana Ruiz';
  pendingName.dispatchEvent(new Event('input'));
  pendingConsent.checked = true;
  pendingConsent.dispatchEvent(new Event('change'));
  await pendingReady.promise;
  pendingSign.click();
  if (Number(credentialCalls) !== 1)
    throw new Error('Confirmed position did not open a passkey');
  positionIsValid = false;
  credential.resolve({} as Credential);
  const pendingTick = Promise.withResolvers<void>();
  setTimeout(pendingTick.resolve, 0);
  await pendingTick.promise;
  if (
    !pendingPanel.textContent?.includes(
      'positions changed or could not be confirmed'
    )
  )
    throw new Error('A changed position did not invalidate passkey approval');
  if (submitted !== 0)
    throw new Error('A changed position submitted a signature');
  pendingPanel.remove();
  await authorizedBrowserCase(deps, relicId, request, statement);
  await evidenceViewCases();
}

/** In the signer's authorized browser the sentence, the approval and the post are the browser's. */
async function authorizedBrowserCase(
  passkeyDeps: ViewerDeps,
  relicId: string,
  request: SigningRequestJSON,
  statement: SigningRequestStatement
): Promise<void> {
  let posted: Record<string, unknown> | undefined;
  let signedChallenge = '';
  let passkeyCalls = 0;
  const deps = {
    ...passkeyDeps,
    credentials: {
      get: () => {
        passkeyCalls++;
        return Promise.resolve(null);
      },
    },
    privateKeys: {
      browser: {
        isAuthorized: () => true,
        ensureSession: async () => ({
          kind: 'signed_in',
          email: 'ana@example.test',
          browserId: 'f'.repeat(64),
          identityId: '1'.repeat(64),
        }),
        signAssertion: async (_: ViewerDeps, input: { challenge: string }) => {
          signedChallenge = input.challenge;
          return { browser_id: 'f'.repeat(64) };
        },
      },
    },
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/signing/signatures')) {
        posted = JSON.parse(init?.body as string) as Record<string, unknown>;
        return Response.json({});
      }
      return Response.json({
        nonce: encodeBase64url(new Uint8Array(32)),
        expires_at: new Date(Date.now() + 300000).toISOString(),
        public_key: null,
        browser: { browser_id: 'f'.repeat(64) },
        request_id: statement.request_id,
        version: 1,
        version_digest: statement.ciphertext_sha256,
        content_mac: statement.content_mac,
        request_sha256: signingRequestSha256(statement),
        signer_index: 0,
        signer_identity_id: null,
        opened_receipt_sha256: null,
        consent: {
          id: SIGN_CONSENT_BROWSER_ID,
          text: SIGN_CONSENT_BROWSER_TEXT,
        },
      });
    },
  } as unknown as ViewerDeps;
  const done = Promise.withResolvers<void>();
  const panel = openSignerPanel({
    deps,
    relicId,
    request,
    signerIndex: 0,
    signingKey: new Uint8Array(32),
    onSigned: () => done.resolve(),
  });
  const name = panel.querySelector<HTMLInputElement>(
    'input[autocomplete="name"]'
  )!;
  const consent = panel.querySelector<HTMLInputElement>(
    'input[type="checkbox"]'
  )!;
  const sign = panel.querySelector<HTMLButtonElement>('button.btn.primary')!;
  const ready = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (!consent.disabled) ready.resolve();
  });
  observer.observe(consent, { attributes: true });
  await ready.promise;
  observer.disconnect();
  const words = panel
    .querySelector('.consent')!
    .textContent!.replace('electronically.My', 'electronically. My');
  if (!words.includes(SIGN_CONSENT_BROWSER_TEXT) || words.includes('passkey'))
    throw new Error(`Wrong consent in an authorized browser: ${words}`);
  const enabled = Promise.withResolvers<void>();
  const watching = new MutationObserver(() => {
    if (!sign.disabled) enabled.resolve();
  });
  watching.observe(sign, { attributes: true });
  name.value = 'Ana Ruiz';
  name.dispatchEvent(new Event('input'));
  consent.checked = true;
  consent.dispatchEvent(new Event('change'));
  await enabled.promise;
  watching.disconnect();
  sign.click();
  await done.promise;
  const attestation = posted?.['attestation'] as {
    statements: { statement: { consent: string } }[];
    browser?: unknown;
    credential?: unknown;
  };
  if (
    passkeyCalls !== 0 ||
    signedChallenge === '' ||
    attestation.browser === undefined ||
    attestation.credential !== undefined ||
    attestation.statements[0]?.statement.consent !== SIGN_CONSENT_BROWSER_ID
  )
    throw new Error(`Wrong browser approval: ${JSON.stringify(posted)}`);
  panel.remove();
}
