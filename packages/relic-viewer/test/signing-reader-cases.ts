import {
  attestationChallenge,
  encodeBase64url,
  parseStatement,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import {
  deriveSigningKey,
  layoutCiphertextSha256,
  markCiphertextSha256,
  sealSignatureMark,
  sealSigningLayout,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  buildCertificate,
  RELIC_ID,
  VERSION,
  type Built,
} from '../../relic-format/test/support/signing-builder.ts';
import { virtualPasskey } from '../../relic-format/test/support/virtual-passkey.ts';
import type { AttestRequest, StatementDraft } from '../src/private/keys.ts';
import { contentFromBytes } from '../src/content.ts';
import { mountSigning } from '../src/signing/controller.ts';
import type { ReadyView, ViewerDeps } from '../src/viewer.ts';

type Obj = Record<string, unknown>;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function requestOf(built: Built): SigningRequestJSON {
  const payload = built.cert['request'] as SigningRequestJSON['request'];
  const statement = parseStatement('signing_request', payload.statement);
  const signatures = built.cert['signatures'] as Obj[];
  return {
    request_id: statement.request_id,
    version: VERSION,
    status: 'complete',
    created_at: new Date(statement.at).toISOString(),
    completed_at: built.cert['completed_at'],
    cancelled_at: null,
    request: payload,
    owner: built.cert['owner'],
    signers: statement.signers.map((signer, index) => ({
      index,
      email: signer.email,
      identity: signatures[index]?.['signer_identity'] ?? null,
      status: 'signed',
      served_at: null,
      opened_at: null,
      signature: { ...signatures[index], opened_receipt: null },
    })),
    cancellation: null,
  } as unknown as SigningRequestJSON;
}

async function reissueLayout(
  built: Built,
  request: SigningRequestJSON,
  layout: unknown,
  paged: 'pdf',
  member: string | null
): Promise<SigningRequestJSON> {
  const ciphertext = await sealSigningLayout({
    signingKey: built.signingKey,
    relicId: RELIC_ID,
    version: VERSION,
    signerCount: request.signers.length,
    layout,
    paged,
    member,
  });
  const statement = {
    ...parseStatement('signing_request', request.request.statement),
    layout_sha256: layoutCiphertextSha256(ciphertext),
  };
  const bytes = statementBytes('signing_request', statement);
  const passkey = await virtualPasskey();
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  return {
    ...request,
    request: {
      ...request.request,
      statement: { ...statement },
      layout_ciphertext: ciphertext,
      signature: await signStatement(
        async (data) =>
          new Uint8Array(
            await crypto.subtle.sign(
              { name: 'ECDSA', hash: 'SHA-256' },
              built.owner.sig.privateKey,
              data.slice().buffer as ArrayBuffer
            )
          ),
        bytes
      ),
      attestation: {
        nonce: encodeBase64url(nonce),
        credential: await passkey.assert({
          challenge: encodeBase64url(
            await attestationChallenge(nonce, [bytes])
          ),
          origin: built.origin,
          rpId: built.rpId,
        }),
        credential_id: passkey.credentialId,
        public_key_jwk: passkey.publicKeyJwk,
        alg: -7,
        passkey_registered_at: null,
      },
    },
  };
}

async function mountCase(input: {
  readonly built: Built;
  readonly request?: SigningRequestJSON;
  readonly folderIndex?: number;
  readonly owner?: boolean;
  readonly version?: number;
}): Promise<{
  stage: HTMLElement;
  open: () => void;
  dispose: () => void;
  cancellation: Promise<{ attestation: { statements: StatementDraft[] } }>;
  cancellationAttempts: () => number;
}> {
  const stage = document.createElement('main');
  const page = document.createElement('div');
  const canvas = document.createElement('canvas');
  canvas.className = 'relic-page';
  canvas.dataset['pageCount'] = '1';
  canvas.dataset['pageNumber'] = '1';
  canvas.style.width = '600px';
  canvas.style.height = '800px';
  page.append(canvas);
  stage.append(page);
  document.body.append(stage);
  const content = contentFromBytes(input.built.content);
  const folder =
    input.folderIndex === undefined
      ? undefined
      : {
          whole: content,
          index: input.folderIndex,
          manifest: {
            entries: [
              { path: 'contracts/lease.pdf' },
              { path: 'other/invoice.pdf' },
            ],
          },
        };
  const view = {
    filename: 'lease.pdf',
    content,
    route: 'pdf',
    version: input.version ?? VERSION,
    currentVersion: input.version ?? VERSION,
    versionDigest: input.built.cert['ciphertext_sha256'],
    shareUrl: `${location.origin}/r/test`,
    manage: input.owner ?? false,
    settings: { signing: true },
    keyFor: async () => Uint8Array.from({ length: 16 }, (_, i) => i + 1),
    ...(folder === undefined ? {} : { folder }),
  } as unknown as ReadyView;
  const state = {
    requests: input.request ? [input.request] : [],
    locked_versions: input.request ? [input.request.version] : [],
    me: input.request?.status === 'open' ? { signer_index: 0 } : null,
  };
  const cancellation = Promise.withResolvers<{
    attestation: { statements: StatementDraft[] };
  }>();
  let cancellationAttempts = 0;
  const deps = {
    serviceOrigin: location.origin,
    locationHref: location.href,
    privateKeys: {
      attest: async (_: unknown, attestation: AttestRequest) => {
        check(
          attestation.purpose === 'signing_cancel',
          'wrong attestation purpose'
        );
        check(attestation.relicId === RELIC_ID, 'wrong attestation relik');
        cancellationAttempts++;
        return {
          bundle: {
            statements: attestation.build(input.built.owner.identityId),
          },
        };
      },
    },
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/auth/session'))
        return Response.json({ email: null });
      if (url.endsWith('/signing/read')) return Response.json(state);
      if (url.endsWith('/signing/cancel')) {
        cancellation.resolve(JSON.parse(String(init?.body)));
        return Response.json({ ...input.request, status: 'cancelled' });
      }
      throw new Error(`unexpected test request: ${url}`);
    },
  } as unknown as ViewerDeps;
  const ready = Promise.withResolvers<() => void>();
  const dispose = mountSigning({
    view,
    relicId: RELIC_ID,
    deps,
    usercontentOrigin: location.origin,
    stage,
    onAvailable: (open) => {
      if (open) ready.resolve(open);
    },
    onOpenVersion: () => {},
    onSignIn: () => {},
  });
  return {
    stage,
    open: await ready.promise,
    cancellation: cancellation.promise,
    cancellationAttempts: () => cancellationAttempts,
    dispose: () => {
      dispose();
      stage.remove();
    },
  };
}

async function composerCase(built: Built): Promise<void> {
  const mounted = await mountCase({ built, owner: true });
  const ready = Promise.withResolvers<HTMLElement>();
  const observer = new MutationObserver(() => {
    const panel = document.querySelector<HTMLElement>(
      '[aria-label="Request signatures"]'
    );
    if (panel) {
      observer.disconnect();
      ready.resolve(panel);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  mounted.open();
  const panel = await ready.promise;
  const addBox = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Add box on this page'
  );
  check(addBox, 'missing placement control');
  const placement = addBox.closest<HTMLElement>('section');
  check(placement, 'missing placement section');
  check(!placement.hidden, 'single PDF composer lost placement');
  addBox.click();
  check(
    panel.textContent?.includes('1 box'),
    'single PDF placement no longer works'
  );
  panel
    .querySelector<HTMLButtonElement>('[aria-label="Close signing"]')
    ?.click();
  mounted.dispose();
}

export async function signingReaderCases(): Promise<void> {
  const built = await buildCertificate({
    access: 'public',
    signers: 2,
    origin: location.origin,
  });
  const request = requestOf(built);
  for (const badRoster of [
    [null, request.signers[1]],
    { 0: request.signers[0], 1: request.signers[1], length: 2 },
  ]) {
    const rejected = {
      ...request,
      status: 'open' as const,
      signers: badRoster,
    } as unknown as SigningRequestJSON;
    const mounted = await mountCase({ built, request: rejected });
    mounted.open();
    const refusal = document.querySelector<HTMLElement>(
      '[aria-label="Signing request refused"]'
    );
    check(refusal, 'signing refusal panel missing');
    check(
      refusal.textContent?.includes('could not be verified'),
      'a malformed active-signer roster hid the refusal'
    );
    refusal.querySelector<HTMLButtonElement>('button')?.click();
    mounted.dispose();
  }
  for (const badStatement of [null, undefined, []]) {
    const malformed = {
      ...request,
      status: 'open' as const,
      signers: request.signers.map((entry, index) =>
        index === 1 && entry.signature
          ? {
              ...entry,
              signature: { ...entry.signature, statement: badStatement },
            }
          : index === 0
            ? { ...entry, status: 'ready' as const, signature: null }
            : entry
      ),
    } as unknown as SigningRequestJSON;
    const malformedView = await mountCase({ built, request: malformed });
    malformedView.open();
    const statusPanel = document.querySelector<HTMLElement>(
      '[aria-label="Signing"]'
    );
    check(statusPanel, 'signing status panel missing');
    check(
      statusPanel?.textContent?.includes('Signature unverified'),
      'a malformed signature statement was not shown as unverified'
    );
    check(
      [...statusPanel.querySelectorAll('button')].some(
        (button) => button.textContent === 'Sign'
      ),
      'a malformed signature statement hid the other signer’s action'
    );
    statusPanel
      .querySelector<HTMLButtonElement>('[aria-label="Close signing"]')
      ?.click();
    malformedView.dispose();
  }
  const renamed = {
    ...request,
    signers: request.signers.map((entry, index) =>
      index === 0 ? { ...entry, email: 'impostor@example.test' } : entry
    ),
  };
  const renamedView = await mountCase({ built, request: renamed });
  check(
    !renamedView.stage.textContent?.includes('impostor@example.test'),
    'an unsigned signer email appeared in the document'
  );
  check(
    !renamedView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'an unsigned signer email produced a completion claim'
  );
  renamedView.open();
  const renamedRefusal = document.querySelector<HTMLElement>(
    '[aria-label="Signing request refused"]'
  );
  check(
    renamedRefusal &&
      !document.body.textContent?.includes('impostor@example.test'),
    'an unsigned signer email appeared in the status panel'
  );
  renamedRefusal.querySelector<HTMLButtonElement>('button')?.click();
  renamedView.dispose();

  const invalid = {
    ...request,
    request: { ...request.request, signature: 'invalid' },
  };
  const invalidView = await mountCase({ built, request: invalid });
  check(
    !invalidView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'an untrusted request produced a completion claim'
  );
  check(
    invalidView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('service reports'),
    'server-reported lock was not distinguished from verified signing'
  );
  invalidView.dispose();
  for (const index of [0, 1]) {
    const openRequest = { ...request, status: 'open' as const };
    const mounted = await mountCase({
      built,
      request: openRequest,
      folderIndex: index,
    });
    check(
      !mounted.stage.querySelector('.signing-box-overlay'),
      `legacy boxes appeared on folder member ${index}`
    );
    mounted.open();
    const refusal = document.querySelector<HTMLElement>(
      '[aria-label="Signing request refused"]'
    );
    check(refusal, 'signing refusal panel missing');
    check(
      refusal?.textContent?.includes('folder'),
      `folder member ${index} did not explain the refusal`
    );
    check(
      ![...refusal.querySelectorAll('button')].some(
        (button) => button.textContent === 'Cancel request'
      ),
      'a non-owner could cancel the request'
    );
    refusal.querySelector<HTMLButtonElement>('button')?.click();
    mounted.dispose();
  }
  const ownerRefusal = await mountCase({
    built,
    request: { ...request, status: 'open' },
    folderIndex: 0,
    owner: true,
  });
  ownerRefusal.open();
  const ownerPanel = document.querySelector<HTMLElement>(
    '[aria-label="Signing request refused"]'
  );
  check(ownerPanel, 'owner signing refusal panel missing');
  const ownerCancel = [...ownerPanel.querySelectorAll('button')].find(
    (button) => button.textContent === 'Cancel request'
  );
  check(ownerCancel, 'owner cannot cancel a refused folder request');
  ownerCancel.click();
  check(ownerCancel.textContent === 'Confirm cancellation', 'no confirmation');
  check(
    ownerRefusal.cancellationAttempts() === 0,
    'cancelled before confirmation'
  );
  const cancellationClosed = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (!ownerPanel.isConnected) {
      observer.disconnect();
      cancellationClosed.resolve();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  ownerCancel.click();
  const cancellation = await ownerRefusal.cancellation;
  check(
    cancellation.attestation.statements.length === 1 &&
      cancellation.attestation.statements[0]?.kind === 'signing_cancel' &&
      cancellation.attestation.statements[0]?.statement['request_id'] ===
        request.request_id &&
      cancellation.attestation.statements[0]?.statement['relic_id'] ===
        RELIC_ID &&
      cancellation.attestation.statements[0]?.statement['owner_identity_id'] ===
        built.owner.identityId,
    'owner cancellation did not send the correct signed statement'
  );
  await cancellationClosed.promise;
  ownerRefusal.dispose();
  await composerCase(built);

  const valid = await mountCase({ built, request });
  check(
    valid.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'verified signatures did not produce the completion banner'
  );
  check(
    !valid.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes(String(request.completed_at)),
    'unsigned server completion time appeared as verified'
  );
  valid.dispose();

  const wrongKeyMark = await sealSignatureMark({
    signingKey: await deriveSigningKey(new Uint8Array(16)),
    relicId: RELIC_ID,
    version: VERSION,
    mark: { v: 1, name: 'Signer 1', strokes: null },
  });
  const originalSignature = request.signers[1]!.signature!;
  if (originalSignature.browser !== undefined)
    throw new Error('passkey fixture');
  const wrongMarkStatement = {
    ...parseStatement('signature', originalSignature.statement),
    mark_sha256: markCiphertextSha256(wrongKeyMark),
  };
  const wrongMarkBytes = statementBytes('signature', wrongMarkStatement);
  const passkey = built.passkeys[1]!;
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const credential = await passkey.assert({
    challenge: encodeBase64url(
      await attestationChallenge(nonce, [wrongMarkBytes])
    ),
    origin: built.origin,
    rpId: built.rpId,
  });
  const wrongMarkRequest = {
    ...request,
    signers: request.signers.map((entry, index) =>
      index === 1
        ? {
            ...entry,
            signature: {
              ...originalSignature,
              statement: { ...wrongMarkStatement },
              mark_ciphertext: wrongKeyMark,
              webauthn: {
                ...originalSignature.webauthn,
                nonce: encodeBase64url(nonce),
                credential,
              },
            },
          }
        : entry
    ),
  };
  const wrongMarkView = await mountCase({ built, request: wrongMarkRequest });
  check(
    !wrongMarkView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'a hash-bound mark sealed with another key produced a completion claim'
  );
  wrongMarkView.open();
  const wrongMarkStatus = document.querySelector<HTMLElement>(
    '[aria-label="Signing"]'
  );
  check(wrongMarkStatus, 'signing status panel missing for wrong-key mark');
  check(
    wrongMarkStatus.textContent?.includes('Signature unverified'),
    'a hash-bound mark sealed with another key was not shown as unverified'
  );
  wrongMarkStatus
    .querySelector<HTMLButtonElement>('[aria-label="Close signing"]')
    ?.click();
  wrongMarkView.dispose();
  const withheldWrongMarkView = await mountCase({
    built,
    request: {
      ...wrongMarkRequest,
      signers: wrongMarkRequest.signers.map((entry, index) =>
        index === 1 && entry.signature
          ? {
              ...entry,
              signature: {
                ...entry.signature,
                opened_receipt: null,
                opened_receipt_withheld: true,
              },
            }
          : entry
      ),
    },
  });
  check(
    !withheldWrongMarkView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'a withheld receipt allowed an unreadable mark to count as signed'
  );
  withheldWrongMarkView.dispose();

  const truncatedRosterView = await mountCase({
    built,
    request: { ...request, signers: request.signers.slice(0, 1) },
  });
  check(
    !truncatedRosterView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'a truncated response roster produced a completion claim'
  );
  truncatedRosterView.dispose();

  const missing = {
    ...request,
    signers: request.signers.map((entry, i) =>
      i === 1 ? { ...entry, signature: null } : entry
    ),
  };
  const missingView = await mountCase({ built, request: missing });
  check(
    !missingView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'missing signature produced a completion claim'
  );
  missingView.dispose();

  const copied = {
    ...request,
    signers: request.signers.map((entry, i) =>
      i === 1 ? { ...entry, signature: request.signers[0]!.signature } : entry
    ),
  };
  const copiedView = await mountCase({ built, request: copied });
  check(
    !copiedView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'a copied signature was counted for another roster index'
  );
  copiedView.dispose();

  const tampered = {
    ...request,
    signers: request.signers.map((entry, i) =>
      i === 1 && entry.signature
        ? {
            ...entry,
            signature: {
              ...entry.signature,
              mark_ciphertext: request.signers[0]!.signature!.mark_ciphertext,
            },
          }
        : entry
    ),
  };
  const tamperedView = await mountCase({ built, request: tampered });
  check(
    !tamperedView.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'a changed signature mark produced a completion claim'
  );
  tamperedView.dispose();

  const v2 = await reissueLayout(
    built,
    request,
    {
      v: 2,
      member: 'contracts/lease.pdf',
      boxes: [{ signer: 0, page: 1, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } }],
    },
    'pdf',
    'contracts/lease.pdf'
  );
  const v2View = await mountCase({
    built,
    request: v2,
    folderIndex: 0,
  });
  check(
    v2View.stage.querySelector('.signing-box-overlay'),
    'v2 folder box was not placed on its selected member'
  );
  v2View.dispose();

  const older = await mountCase({ built, request, version: VERSION + 1 });
  check(
    !older.stage
      .querySelector('.signing-lock')
      ?.textContent?.includes('signed by everyone'),
    'a different version produced a completion claim'
  );
  older.dispose();

  const empty = await reissueLayout(
    built,
    request,
    { v: 1, boxes: [] },
    'pdf',
    null
  );
  const unsigned = {
    ...empty,
    status: 'open' as const,
    signers: empty.signers.map((entry, index) =>
      index === 0
        ? { ...entry, status: 'ready' as const, signature: null }
        : entry
    ),
  };
  for (const index of [0, 1]) {
    const mounted = await mountCase({
      built,
      request: unsigned,
      folderIndex: index,
    });
    check(
      mounted.stage.querySelector('.sig-block'),
      `empty legacy layout did not remain usable on member ${index}`
    );
    check(
      mounted.stage.querySelector<HTMLButtonElement>('.sig-block button')
        ?.textContent === 'Sign here',
      `empty legacy layout did not offer signing on member ${index}`
    );
    mounted.dispose();
  }
}
