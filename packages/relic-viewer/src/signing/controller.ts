import {
  formatFingerprint,
  identityFingerprint,
  parseStatement,
  rosterAdmits,
  type GrantJSON,
} from '@relic/format/private';
import {
  deriveSigningKey,
  openSignatureMark,
  signatureEvidence,
  verifySignatureRecord,
  type SigningRequestJSON,
  type SigningLayout,
} from '@relic/format/signing';
import { readSession } from '../comments.ts';
import { decisionShareProof } from '../decisions.ts';
import { frameChannel, type FrameChannel } from '../frame-channel.ts';
import { privateApi } from '../private/fingerprint-input.ts';
import { pinnedOwnerFor } from '../private/open.ts';
import { rosterGrants } from '../private/rekey.ts';
import { observeRosterFloor } from '../private/roster-floor.ts';
import { keyForView, type ReadyView, type ViewerDeps } from '../viewer.ts';
import {
  signingApi,
  verifyViewerSigningRequest,
  type SigningPlacement,
} from './api.ts';
import {
  mountSigningBoxes,
  signingPagesFit,
  type SigningBoxAppearance,
} from './boxes.ts';
import type { SigningPlacementResult } from './frame-protocol.ts';
import { openSigningCertificate } from './certificate.ts';
import { mountDocxSigningHost, type DocxSigningHost } from './docx-host.ts';
import { createSignatureMarkSvg } from './mark-svg.ts';
import { openSigningComposer } from './composer.ts';
import { openSignerPanel } from './panel.ts';
import { formatSignedAt, type SigningPrintSummary } from './print-summary.ts';
import { openSigningStatus, signingCancelButton } from './status.ts';
import { mayRequestSignatures } from './signable.ts';
export function showPausedSigning(
  signingEnabled: boolean,
  status: string | undefined,
  listedSigner: boolean,
  trusted: boolean
): boolean {
  return !signingEnabled && status === 'open' && listedSigner && trusted;
}

export function signingRefusalMessage(
  failure: string,
  ownerEmail: string
): string {
  if (
    failure === 'signing_content_mismatch' ||
    failure === 'signing_digest_mismatch'
  )
    return `This file doesn't match the one you were asked to sign. Don't sign it. Ask ${ownerEmail} (claimed) to send the request again.`;
  if (failure === 'signing_page_invalid')
    return `This request places a signature box beyond the last page. Don't sign it. Ask ${ownerEmail} (claimed) to send the request again.`;
  if (failure === 'signing_owner_mismatch')
    return "This signing request isn't signed by this relik's owner.";
  if (failure === 'signing_layout_ambiguous')
    return "This request places signature boxes on a folder PDF without identifying the file. Don't sign it. Ask the owner to send a new request without boxes.";
  if (failure === 'signing_layout_unsupported')
    return 'This request was made with a newer version of Relik. Reload the page to view it.';
  return "This signing request could not be verified. Don't sign it.";
}

/** Report withheld receipt evidence separately from a failed signature. */
export function signatureEvidenceStatus(
  checks: readonly { readonly id: string; readonly ok: boolean }[],
  withheld: boolean
): 'verified' | 'withheld' | 'invalid' {
  if (checks.length === 0) return 'invalid';
  if (checks.every((check) => check.ok)) return 'verified';
  if (
    withheld &&
    checks.some((check) => check.id === 'opened_receipt' && !check.ok) &&
    checks.every((check) => check.ok || check.id === 'opened_receipt')
  )
    return 'withheld';
  return 'invalid';
}

/** Verify each record against both the signed request and its response row. */
export async function verifyViewerSignatures(input: {
  readonly request: SigningRequestJSON;
  readonly signingKey: Uint8Array;
  readonly relicId: string;
  readonly origin: string;
}): Promise<{
  verified: Set<number>;
  withheld: Set<number>;
  appearances: Map<number, SigningBoxAppearance>;
  signedAt: Map<number, number>;
}> {
  const verified = new Set<number>();
  const withheld = new Set<number>();
  const appearances = new Map<number, SigningBoxAppearance>();
  const signedAt = new Map<number, number>();
  for (const row of input.request.signers) {
    const record = row.signature;
    if (!record) {
      if (row.status === 'signed')
        appearances.set(row.index, { state: 'unverified' });
      continue;
    }
    try {
      const checks = await verifySignatureRecord({
        request: input.request.request,
        record: {
          statement: record.statement,
          identity_signature: record.identity_signature ?? '',
          mark_ciphertext: record.mark_ciphertext,
          ...signatureEvidence(record),
          signer_identity: row.identity,
          opened_receipt: record.opened_receipt,
        },
        origin: input.origin,
        rpId: new URL(input.origin).hostname,
      });
      const evidence = signatureEvidenceStatus(
        checks,
        record.opened_receipt_withheld === true &&
          record.opened_receipt === null
      );
      if (evidence === 'invalid') throw new Error('signature_invalid');
      const statement = parseStatement('signature', record.statement);
      if (statement.signer_index !== row.index)
        throw new Error('signature_invalid');
      const index = statement.signer_index;
      const mark = await openSignatureMark({
        signingKey: input.signingKey,
        relicId: input.relicId,
        version: input.request.version,
        ciphertext: record.mark_ciphertext,
      });
      if (evidence === 'withheld') {
        appearances.set(index, { state: 'withheld' });
        withheld.add(index);
      } else {
        appearances.set(index, {
          state: 'signed',
          mark,
          caption: `${statement.signer_email} · ${formatSignedAt(statement.at)}`,
        });
      }
      verified.add(index);
      signedAt.set(index, statement.at);
    } catch {
      appearances.set(row.index, { state: 'unverified' });
    }
  }
  return { verified, withheld, appearances, signedAt };
}

interface ComposerLease {
  pending: boolean;
  submitting: boolean;
  stale?: boolean;
  panel?: HTMLElement;
}

const stageComposers = new WeakMap<HTMLElement, ComposerLease>();

interface SigningResource {
  pending?: ComposerLease;
  readonly listeners: Set<
    (
      event: 'started' | 'settled',
      lease: ComposerLease,
      success: boolean
    ) => void
  >;
}
const signingResources = new Map<string, SigningResource>();

/** All async results decorate the mounted page; they never redraw the document. */
export function mountSigning(input: {
  readonly view: ReadyView;
  readonly relicId: string;
  readonly deps: ViewerDeps;
  readonly usercontentOrigin: string;
  readonly stage: HTMLElement;
  readonly onAvailable: (open: (() => void) | undefined) => void;
  readonly onOpenVersion: (version: number) => void;
  readonly onSignIn: (done: () => void) => void;
}): () => void {
  let disposed = false;
  let disposeBoxes: (() => void) | undefined;
  const printAbort = new AbortController();
  let replacement: (() => void) | undefined;
  const additions: HTMLElement[] = [];
  let composerLease: ComposerLease | undefined;
  let placementObserver: MutationObserver | undefined;
  const releaseComposer = (): void => {
    if (!composerLease || stageComposers.get(input.stage) !== composerLease)
      return;
    const lease = composerLease;
    stageComposers.delete(input.stage);
    composerLease = undefined;
    lease.panel?.dispatchEvent(new Event('relic:signing-dispose'));
  };
  const view = input.view;
  const refresh = (): void => {
    disposed = true;
    releaseComposer();
    placementObserver?.disconnect();
    printAbort.abort();
    disposeBoxes?.();
    resource.listeners.delete(onResourceChange);
    for (const addition of additions) addition.remove();
    input.onAvailable(undefined);
    replacement = mountSigning(input);
  };
  const resourceKey = JSON.stringify([
    input.deps.serviceOrigin,
    input.relicId,
    view.version,
  ]);
  const resource: SigningResource = signingResources.get(resourceKey) ?? {
    listeners: new Set(),
  };
  signingResources.set(resourceKey, resource);
  let pendingNotice: HTMLElement | undefined;
  const onResourceChange = (
    event: 'started' | 'settled',
    lease: ComposerLease,
    success: boolean
  ): void => {
    if (disposed) return;
    if (event === 'started') {
      if (composerLease !== lease && !pendingNotice) {
        pendingNotice = document.createElement('p');
        pendingNotice.className = 'signing-strip';
        pendingNotice.textContent =
          'A signing request for this version is being sent.';
        input.stage.prepend(pendingNotice);
        additions.push(pendingNotice);
      }
      return;
    }
    pendingNotice?.remove();
    pendingNotice = undefined;
    if (!success && composerLease === lease) return;
    const editor = composerLease;
    if (editor && editor !== lease && editor.panel?.isConnected) {
      editor.stale = true;
      const notice = editor.panel.querySelector<HTMLElement>('[role="status"]');
      if (notice)
        notice.textContent =
          'The signing state changed. Close this editor to reload it before sending.';
      const send =
        editor.panel.querySelector<HTMLButtonElement>('button.btn.primary');
      if (send) send.disabled = true;
      return;
    }
    refresh();
  };
  resource.listeners.add(onResourceChange);
  if (resource.pending) onResourceChange('started', resource.pending, false);
  void (async () => {
    const key = await keyForView(view)(view.version);
    const signingKey = await deriveSigningKey(key);
    const shareProof =
      view.access === 'private' ? undefined : await decisionShareProof(key);
    const api = signingApi(input.deps, input.relicId, shareProof);
    const state = await api.read();
    const session = await readSession(input.deps);
    if (disposed) return;
    const request =
      state.requests.find((item) => item.status === 'open') ??
      state.requests.find((item) => item.status !== 'cancelled') ??
      state.requests[0];
    const content = view.folder?.whole ?? view.content;
    const member = view.folder
      ? view.folder.manifest.entries[view.folder.index]!.path
      : null;
    const members = view.folder
      ? view.folder.manifest.entries.map((entry) => entry.path)
      : null;
    const paged =
      view.route === 'pdf'
        ? 'pdf'
        : view.route === 'sandboxed-document' && view.documentKind === 'docx'
          ? 'docx'
          : null;
    const pin =
      view.access === 'private' ? pinnedOwnerFor(input.relicId) : undefined;
    const owner = view.manage === true;
    const mayRequest = mayRequestSignatures(view);
    let trusted = false;
    let failure = '';
    let layout: SigningLayout | undefined;
    let placement: SigningPlacement = 'none';
    if (request && request.version === view.version) {
      try {
        const result = await verifyViewerSigningRequest({
          request,
          relicId: input.relicId,
          version: view.version,
          digest: view.versionDigest,
          content,
          signingKey,
          access: view.access === 'private' ? 'private' : 'public',
          origin: input.deps.serviceOrigin,
          ...(pin ? { pinnedOwnerIdentityId: pin.identityId } : {}),
          paged,
          member,
          members,
        });
        layout = result.layout;
        placement = result.placement;
        trusted = true;
      } catch (error) {
        failure =
          error instanceof Error ? error.message : 'signing_request_invalid';
      }
    }
    if (trusted && layout && placement === 'here' && paged === 'pdf') {
      let canvas =
        input.stage.querySelector<HTMLCanvasElement>('canvas.relic-page');
      if (!canvas?.dataset['pageCount']) {
        const { promise, resolve } = Promise.withResolvers<void>();
        const finish = (): void => {
          clearTimeout(timer);
          input.stage.removeEventListener('relic:page-changed', finish);
          resolve();
        };
        const timer = setTimeout(finish, 20_000);
        input.stage.addEventListener('relic:page-changed', finish, {
          once: true,
        });
        await promise;
        canvas =
          input.stage.querySelector<HTMLCanvasElement>('canvas.relic-page');
      }
      const count = Number(canvas?.dataset['pageCount']);
      if (!signingPagesFit(layout.boxes, count)) {
        trusted = false;
        failure = 'signing_page_invalid';
      }
    }
    const evidence =
      request && trusted
        ? await verifyViewerSignatures({
            request,
            signingKey,
            relicId: input.relicId,
            origin: input.deps.serviceOrigin,
          })
        : {
            verified: new Set<number>(),
            withheld: new Set<number>(),
            appearances: new Map<number, SigningBoxAppearance>(),
            signedAt: new Map<number, number>(),
          };
    const verifiedSignatures = evidence.verified;
    const withheldSignatures = evidence.withheld;
    const appearances = evidence.appearances;
    const signedRosterCount =
      request && trusted
        ? parseStatement('signing_request', request.request.statement).signers
            .length
        : 0;
    if (disposed) return;
    const signerIndex = state.me?.signer_index;
    const signer =
      !trusted || signerIndex === undefined
        ? undefined
        : request?.signers.find((entry) => entry.index === signerIndex);
    const paused = view.settings?.signing === false;
    if (
      paused &&
      !showPausedSigning(false, request?.status, signer !== undefined, trusted)
    )
      return;
    const canSign =
      !paused &&
      trusted &&
      request?.status === 'open' &&
      signer?.status === 'ready';
    const ownDocxIndexes =
      layout?.boxes.flatMap((box, index) =>
        box.signer === signerIndex && 'anchor' in box ? [index] : []
      ) ?? [];
    let docxBridge: DocxSigningHost | undefined;
    let placementReport:
      | {
          readonly channel: FrameChannel;
          readonly results: readonly SigningPlacementResult[];
        }
      | undefined;
    let placementButton: HTMLButtonElement | undefined;
    let placementNotice: HTMLElement | undefined;
    let placementEpoch = 0;
    const resolvedDocxPages = (): readonly number[] | undefined => {
      if (ownDocxIndexes.length === 0) return [];
      const editor = stageComposers.get(input.stage);
      if (editor?.pending || editor?.panel?.isConnected) return undefined;
      if (placement !== 'here' || paged !== 'docx' || !placementReport)
        return undefined;
      const root = input.stage.querySelector<HTMLElement>('.doc-document');
      const frame = root?.querySelector<HTMLIFrameElement>('iframe');
      if (
        root?.dataset['renderState'] !== 'ready' ||
        !frame ||
        !docxBridge?.canUse(frame) ||
        frameChannel(frame) !== placementReport.channel
      )
        return undefined;
      const pages: number[] = [];
      for (const index of ownDocxIndexes) {
        const result = placementReport.results.find(
          (item) => item.index === index
        );
        if (!result?.anchored || result.page === null) return undefined;
        pages.push(result.page);
      }
      return pages;
    };
    const signingBlocked = (): string | undefined => {
      if (ownDocxIndexes.length === 0) return undefined;
      const editor = stageComposers.get(input.stage);
      if (editor?.pending || editor?.panel?.isConnected)
        return 'Close the signature request editor before signing.';
      if (placement === 'elsewhere' && layout?.v === 2)
        return `Open ${layout.member} to confirm your signature positions before signing.`;
      if (!resolvedDocxPages())
        return 'Your signature positions could not be confirmed. Reopen signing after the document is ready, or ask the owner to send a new request.';
      return undefined;
    };
    const updatePlacement = (): void => {
      const blocked = signingBlocked();
      if (placementButton) {
        if (placementButton.disabled !== (blocked !== undefined))
          placementButton.disabled = blocked !== undefined;
        if (placementButton.title !== (blocked ?? ''))
          placementButton.title = blocked ?? '';
      }
      if (placementNotice && placementNotice.textContent !== (blocked ?? ''))
        placementNotice.textContent = blocked ?? '';
    };
    const invalidatePlacement = (): void => {
      placementEpoch++;
      placementReport = undefined;
      updatePlacement();
    };
    if (request && trusted && signerIndex !== undefined) {
      const banner = document.createElement('div');
      banner.className = 'signing-strip';
      const fingerprint = formatFingerprint(
        await identityFingerprint(
          request.owner.identity.identity_id,
          request.owner.identity.email
        )
      );
      if (disposed) return;
      const description = document.createElement('span');
      const ownerName = document.createElement('strong');
      ownerName.textContent = `${request.owner.identity.email} (claimed)`;
      description.append(
        ownerName,
        ` asked you to sign version ${request.version}`
      );
      const fingerprintLabel = document.createElement('span');
      fingerprintLabel.className = 'signing-fingerprint';
      fingerprintLabel.textContent = `Owner ${fingerprint}`;
      banner.append(description, fingerprintLabel);
      if (paused) {
        const notice = document.createElement('span');
        notice.textContent = 'Signing is paused by the owner.';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn primary';
        button.textContent = 'Sign here';
        button.disabled = true;
        banner.append(notice, button);
      }
      const row = input.stage.closest('.relic-row');
      if (row) row.before(banner);
      else input.stage.prepend(banner);
      additions.push(banner);
    }
    const sign = () => {
      if (
        disposed ||
        !canSign ||
        !request ||
        signerIndex === undefined ||
        signingBlocked()
      )
        return;
      const pages = resolvedDocxPages();
      const approvedEpoch = placementEpoch;
      openSignerPanel({
        deps: input.deps,
        relicId: input.relicId,
        request,
        signerIndex,
        signingKey,
        ...(layout === undefined ? {} : { layout }),
        placement,
        ...(view.folder
          ? {
              folder: {
                name: view.folder.header.name,
                count: view.folder.manifest.entries.length,
              },
            }
          : {}),
        ...(ownDocxIndexes.length > 0 && pages
          ? {
              position: {
                pages,
                valid: () => {
                  const current = resolvedDocxPages();
                  return (
                    current !== undefined &&
                    current.length === pages.length &&
                    current.every((page, index) => page === pages[index]) &&
                    placementEpoch === approvedEpoch
                  );
                },
              },
            }
          : {}),
        signedCount: verifiedSignatures.size,
        ...(shareProof === undefined ? {} : { shareProof }),
        ...(view.signingIdentity === undefined
          ? {}
          : { identity: view.signingIdentity }),
        onSigned: refresh,
      });
    };
    if (request && trusted && layout) {
      if (placement === 'here' && paged === 'pdf') {
        disposeBoxes = mountSigningBoxes({
          stage: input.stage,
          boxes: () => layout!.boxes,
          signer: () => signerIndex ?? -1,
          editable: false,
          onChange: () => {},
          appearance: (index) => appearances.get(index),
          onSign: sign,
        });
      }
      if (placement === 'here' && paged === 'docx') {
        const bridge = mountDocxSigningHost({
          stage: input.stage,
          editable: false,
          generation: () => 0,
          signer: () => signerIndex ?? 0,
          boxes: () =>
            layout!.boxes.map((box, index) => {
              const appearance = appearances.get(box.signer);
              return {
                ...box,
                index,
                state:
                  appearance?.state ??
                  (box.signer === signerIndex && canSign ? 'mine' : 'other'),
                ...(appearance?.state === 'signed'
                  ? { mark: appearance.mark, caption: appearance.caption }
                  : {}),
              };
            }),
          onNavigation: invalidatePlacement,
          onPlacementInvalidated: invalidatePlacement,
          onAvailabilityChange: (state) => {
            if (state === 'suspended') invalidatePlacement();
            else updatePlacement();
          },
          onMessage: (message, channel) => {
            if (message.type === 'relic:signing-placed') {
              if (
                !placementReport ||
                placementReport.channel !== channel ||
                JSON.stringify(placementReport.results) !==
                  JSON.stringify(message.results)
              )
                placementEpoch++;
              placementReport = { channel, results: message.results };
              updatePlacement();
              return;
            }
            if (message.type !== 'relic:signing-box-activate') return;
            if (layout!.boxes[message.index]?.signer === signerIndex) sign();
          },
        });
        docxBridge = bridge;
        disposeBoxes = () => bridge.dispose();
      }
      if (
        placement === 'here' &&
        paged === 'docx' &&
        ownDocxIndexes.length > 0
      ) {
        placementObserver = new MutationObserver((records) => {
          const root = input.stage.querySelector<HTMLElement>('.doc-document');
          const frame = root?.querySelector<HTMLIFrameElement>('iframe');
          if (
            (placementReport &&
              (!frame || frameChannel(frame) !== placementReport.channel)) ||
            records.some(
              (record) =>
                record.type === 'attributes' &&
                record.attributeName === 'data-render-state' &&
                record.oldValue !==
                  (record.target as HTMLElement).dataset['renderState']
            )
          ) {
            placementEpoch++;
            placementReport = undefined;
          }
          updatePlacement();
        });
        placementObserver.observe(input.stage, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-render-state'],
          attributeOldValue: true,
        });
      }
      if (
        paged !== 'pdf' ||
        placement !== 'here' ||
        !layout.boxes.some((box) => box.signer === signerIndex)
      ) {
        const block = document.createElement('section');
        block.className = 'sig-block';
        block.setAttribute('aria-label', 'Signatures');
        const heading = document.createElement('h3');
        heading.textContent = `Signatures · version ${request.version}`;
        block.appendChild(heading);
        for (const entry of request.signers) {
          const row = document.createElement('p');
          row.textContent = `${entry.email}: ${entry.status === 'signed' ? (withheldSignatures.has(entry.index) ? 'Signed (receipt withheld)' : verifiedSignatures.has(entry.index) ? 'Signed' : 'Signature unverified') : 'Waiting'}`;
          const appearance = appearances.get(entry.index);
          if (appearance?.state === 'signed') {
            const mark = createSignatureMarkSvg(appearance.mark);
            mark.style.width = '12rem';
            mark.style.height = '3.6rem';
            row.appendChild(mark);
          }
          if (entry.index === signerIndex && canSign) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn primary';
            button.textContent = 'Sign here';
            button.addEventListener('click', sign);
            placementButton = button;
            placementNotice = document.createElement('span');
            placementNotice.className = 'panel-notice';
            row.appendChild(placementNotice);
            updatePlacement();
            row.appendChild(button);
          }
          block.appendChild(row);
        }
        input.stage.appendChild(block);
        additions.push(block);
      }
      const summary: SigningPrintSummary = {
        version: request.version,
        ciphertextSha256: view.versionDigest,
        member,
        signers: request.signers.map((entry) => {
          const state = appearances.get(entry.index)?.state ?? 'unsigned';
          const signedAt = evidence.signedAt.get(entry.index);
          return {
            email: entry.email,
            state,
            ...((state === 'signed' || state === 'withheld') &&
            signedAt !== undefined
              ? { signedAt }
              : {}),
          };
        }),
      };
      if ((placement === 'here' || placement === 'none') && paged === 'pdf') {
        const print = document.createElement('button');
        print.type = 'button';
        print.className = 'btn';
        print.textContent = 'Print with signatures';
        print.addEventListener('click', () => {
          print.disabled = true;
          void import('./print-pdf.ts')
            .then(async ({ renderPdfPrint }) => {
              const job = await renderPdfPrint({
                content: view.content,
                boxes: layout!.boxes,
                appearance: (index) => appearances.get(index),
                summary,
                signal: printAbort.signal,
              });
              const finishPrint = (): void => {
                window.removeEventListener('afterprint', finishPrint);
                printAbort.signal.removeEventListener('abort', finishPrint);
                job.dispose();
              };
              printAbort.signal.addEventListener('abort', finishPrint, {
                once: true,
              });
              window.addEventListener('afterprint', finishPrint, {
                once: true,
              });
              if (printAbort.signal.aborted) {
                finishPrint();
                return;
              }
              try {
                window.print();
              } catch (error) {
                finishPrint();
                throw error;
              }
            })
            .catch(() => {
              print.textContent = 'Unable to prepare print';
            })
            .finally(() => {
              print.disabled = false;
            });
        });
        input.stage.appendChild(print);
        additions.push(print);
      }
      if ((placement === 'here' || placement === 'none') && paged === 'docx') {
        const print = document.createElement('button');
        print.type = 'button';
        print.className = 'btn';
        print.textContent = 'Print with signatures';
        print.addEventListener('click', () => {
          print.disabled = true;
          void import('./print-docx.ts')
            .then(({ printDocx }) =>
              printDocx({
                usercontentOrigin: input.usercontentOrigin,
                content: view.content,
                boxes: layout!.boxes.map((box, index) => {
                  const appearance = appearances.get(box.signer);
                  return {
                    ...box,
                    index,
                    state: appearance?.state ?? 'other',
                    ...(appearance?.state === 'signed'
                      ? { mark: appearance.mark, caption: appearance.caption }
                      : {}),
                  };
                }),
                summary,
                signal: printAbort.signal,
              })
            )
            .catch((error: unknown) => {
              print.textContent =
                error instanceof Error
                  ? error.message
                  : 'Unable to prepare print';
            })
            .finally(() => {
              print.disabled = false;
            });
        });
        input.stage.appendChild(print);
        additions.push(print);
      }
    }
    if (state.locked_versions?.includes(view.version)) {
      const allSigned =
        trusted &&
        request?.version === view.version &&
        request.status === 'complete' &&
        signedRosterCount > 0 &&
        request.signers.length === signedRosterCount &&
        verifiedSignatures.size === signedRosterCount &&
        request.signers.every(
          (entry, index) =>
            entry.index === index && verifiedSignatures.has(index)
        );
      const banner = document.createElement('p');
      banner.className = 'signing-lock';
      banner.textContent = allSigned
        ? `Version ${view.version} was signed by everyone. The service reports this version is locked.`
        : request?.version === view.version
          ? `The service reports version ${view.version} is locked, but its signatures could not all be verified.`
          : `The service reports version ${view.version} is locked.`;
      input.stage.prepend(banner);
      additions.push(banner);
    }
    async function compose(): Promise<void> {
      let grants: { email: string; identityId: string }[] = [];
      const existing = stageComposers.get(input.stage);
      if (resource.pending) {
        resource.pending.panel?.focus();
        return;
      }
      if (existing?.pending || existing?.submitting) return;
      if (existing?.panel?.isConnected) {
        existing.panel.focus();
        return;
      }
      const lease: ComposerLease = { pending: true, submitting: false };
      stageComposers.set(input.stage, lease);
      composerLease = lease;
      if (ownDocxIndexes.length > 0) placementEpoch++;
      updatePlacement();
      try {
        if (view.access === 'private') {
          const identity = view.signingIdentity;
          if (!identity) throw new Error('identity_required');
          const recipients = await privateApi<{ grants: GrantJSON[] }>(
            input.deps,
            'POST',
            `/api/relics/${encodeURIComponent(input.relicId)}/recipients`
          );
          if (disposed || stageComposers.get(input.stage) !== lease) return;
          const roster = await rosterGrants(
            {
              identityId: identity.identityId,
              sigPublicKey: identity.sigPublicKey,
            },
            input.relicId,
            recipients.grants
          );
          if (disposed || stageComposers.get(input.stage) !== lease) return;
          const floor = observeRosterFloor(identity.identityId, {
            grants: roster.marks,
          });
          const live = new Set(
            roster.live
              .filter((grant) =>
                rosterAdmits(floor.grants?.[grant.key], grant.at)
              )
              .map((grant) => grant.granteeIdentityId)
          );
          grants = recipients.grants
            .filter((grant) => live.has(grant.grantee.identity.identity_id))
            .map((grant) => ({
              email: grant.grantee.email,
              identityId: grant.grantee.identity.identity_id,
            }));
        }
        if (disposed || stageComposers.get(input.stage) !== lease) return;
        const panel = openSigningComposer({
          deps: input.deps,
          relicId: input.relicId,
          version: view.version,
          digest: view.versionDigest,
          content,
          signingKey,
          private: view.access === 'private',
          ...(view.signingIdentity === undefined
            ? {}
            : {
                owner: {
                  identityId: view.signingIdentity.identityId,
                  email: view.signingIdentity.email,
                },
              }),
          grants,
          paged,
          member,
          stage: input.stage,
          shareUrl: view.shareUrl,
          onSubmitting: () => {
            if (lease.stale)
              throw new Error(
                'The signing state changed. Close this editor to reload it before sending.'
              );
            if (resource.pending)
              throw new Error(
                'A signing request for this version is already being sent.'
              );
            resource.pending = lease;
            lease.submitting = true;
            for (const listener of [...resource.listeners])
              listener('started', lease, false);
          },
          onSettled: () => {
            lease.submitting = false;
          },
          onSent: () => {
            if (resource.pending !== lease) return;
            delete resource.pending;
            if (stageComposers.get(input.stage) === lease)
              stageComposers.delete(input.stage);
            if (composerLease === lease) composerLease = undefined;
            for (const listener of [...resource.listeners])
              listener('settled', lease, true);
            if (resource.listeners.size === 0)
              signingResources.delete(resourceKey);
          },
          onFailed: () => {
            if (resource.pending !== lease) return;
            delete resource.pending;
            for (const listener of [...resource.listeners])
              listener('settled', lease, false);
            if (resource.listeners.size === 0)
              signingResources.delete(resourceKey);
          },
        });
        lease.panel = panel;
        panel.addEventListener('click', (event) => {
          if (
            event.target !==
            panel.querySelector('button[aria-label="Close signing"]')
          )
            return;
          if (lease.submitting) return;
          if (stageComposers.get(input.stage) === lease) {
            stageComposers.delete(input.stage);
            if (composerLease === lease) composerLease = undefined;
            placementReport = undefined;
            placementEpoch++;
            updatePlacement();
            if (lease.stale) refresh();
          }
        });
        lease.pending = false;
      } finally {
        if (lease.pending && stageComposers.get(input.stage) === lease) {
          stageComposers.delete(input.stage);
          if (composerLease === lease) composerLease = undefined;
          updatePlacement();
        }
      }
    }
    function open(): void {
      if (!request) {
        if (mayRequest)
          void compose().catch(() => alert('Could not load signing.'));
        return;
      }
      if (request.version !== view.version) {
        input.onOpenVersion(request.version);
        return;
      }
      if (!trusted) {
        const panel = document.createElement('aside');
        panel.className = 'access-panel signing-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'Signing request refused');
        const body = document.createElement('div');
        body.className = 'panel-body';
        const message = document.createElement('p');
        message.className = 'panel-notice is-oxide';
        message.textContent = signingRefusalMessage(
          failure,
          request.owner.identity.email
        );
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'btn';
        close.textContent = 'Close';
        close.addEventListener('click', () => panel.remove());
        body.appendChild(message);
        if (owner && request.status === 'open') {
          const notice = document.createElement('p');
          notice.className = 'panel-notice';
          notice.setAttribute('role', 'status');
          body.append(
            signingCancelButton({
              deps: input.deps,
              relicId: input.relicId,
              requestId: request.request_id,
              panel,
              notice,
              onChanged: refresh,
            }),
            notice
          );
        }
        body.appendChild(close);
        panel.appendChild(body);
        document.body.appendChild(panel);
        return;
      }
      openSigningStatus({
        deps: input.deps,
        relicId: input.relicId,
        request,
        private: view.access === 'private',
        owner,
        verifiedSignatures,
        withheldSignatures,
        placement,
        layoutMember: layout?.v === 2 ? layout.member : null,
        ...(canSign ? { onSign: sign, signingBlocked } : {}),
        ...(signerIndex === undefined ? {} : { signerIndex }),
        ...(signerIndex === undefined && session.kind !== 'verified'
          ? { onSignIn: () => input.onSignIn(refresh) }
          : {}),
        ...(mayRequest
          ? {
              onRequest: () => {
                void compose().catch(() => alert('Could not load signing.'));
              },
            }
          : {}),
        onChanged: refresh,
        onCertificate: () => {
          void openSigningCertificate({
            deps: input.deps,
            relicId: input.relicId,
            requestId: request.request_id,
            signingKey,
            content,
            ...(pin ? { trustedOwnerIdentityId: pin.identityId } : {}),
            ...(shareProof === undefined ? {} : { shareProof }),
          });
        },
      });
    }
    // A live or finished request keeps its entry so no signer is stranded.
    if (mayRequest || (request && request.status !== 'cancelled'))
      input.onAvailable(open);
  })().catch(() => {
    // A server without signing routes leaves the existing document untouched.
  });
  return () => {
    printAbort.abort();
    resource.listeners.delete(onResourceChange);
    if (resource.listeners.size === 0 && !resource.pending)
      signingResources.delete(resourceKey);
    releaseComposer();
    placementObserver?.disconnect();
    disposed = true;
    replacement?.();
    disposeBoxes?.();
    for (const addition of additions) addition.remove();
    input.onAvailable(undefined);
  };
}
