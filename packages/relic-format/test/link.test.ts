import { describe, expect, test } from 'bun:test';
import {
  encodeLinkFragment,
  isLinkFragment,
  linkUrl,
  parseFragment,
  parseLinkFragment,
  relicUrl,
} from '../src/fragment.ts';
import { keyToMnemonic, mnemonicToKey } from '../src/mnemonic.ts';
import {
  advanceRosterFloor,
  type BundledKeyPairs,
  type DevicePublicJSON,
  decryptLinkBundle,
  deriveLinkSecrets,
  deviceFingerprint,
  deviceIdOf,
  editorAdmits,
  editPublishBodySha256,
  encodeBase64url,
  encodeLinkProof,
  encryptLinkBundle,
  generateIdentityKeys,
  generateLinkSecret,
  type IdentityKeys,
  inviteRecipient,
  LinkBundleError,
  type LinkCheck,
  OwnerSealError,
  LinkVerificationError,
  openLinkEscrow,
  openLinkLabel,
  openOwnerTitle,
  parseLinkProof,
  parseStatement,
  RosterStaleError,
  type RosterFloor,
  type SignedOwnerStatementJSON,
  type SignedStatementJSON,
  sealLinkEscrow,
  sealLinkLabel,
  sealOwnerTitle,
  signStatement,
  type StatementKind,
  type StatementMap,
  statementBytes,
  unwrapVersionKey,
  verifyEditorBlock,
  verifyEditorRestore,
  verifyLinkGrant,
  verifyLinkJoin,
  verifyLinkRevocation,
  wrapVersionKey,
} from '../src/private.ts';

const RELIC = '7k2m9qxah3tb0p4dvw8cr1nezf';
const OTHER_RELIC = '7k2m9qxah3tb0p4dvw8cr1nezg';
const OTHER_ID = 'ab'.repeat(32);

// Known answers, computed once with `node:crypto` alone (HKDF, AES-GCM and an
// RFC 9180 base-mode seal written out by hand), then checked in. The link keys
// are RFC 9180 A.3.1 skRm (KEM) and skEm (signature).
const SECRET = Uint8Array.from({ length: 16 }, (_, i) => 0x30 + i);
const KAT = {
  linkId: '0a9941cac00ca47d4256af6cec5fedea00b4a6284f6dcb4aaa84e60af08a84ee',
  linkAuth: '1902ed6ea07feffdc031d6a99d235049f3e17706189d7b4a3cacf06a53f2a8cd',
  linkVerifier:
    '7c3166085a485279c7d5e8f52f3a1699d5346a3406aae6d3d024eabfa67ffae4',
  ownerIdentityId:
    '61acd9e678454d81e039ee5b4ea6900d69cb3a47f8e25d5c53a5634462b7b787',
  kemPublicKey:
    'BP6MGc4JBRkevCmKkkV5JTHybwzs4kYGOei8Oct_cGqCanebTPlpuKDlOcf2L7PTCtaqj4DjDx0Siq_WiiznLqA',
  sigPublicKey:
    'BKknGcYZXVCFEE9GmouYFNWDj_crYFAeLERm5eZ7MlrJhTbXthoa9LeOW3-VHAkAvoY8QDzmXJv8uTgmVyItGMQ',
  kemPrivateScalar: '885_2uV-GjENh_HrvebzKL4Kmc28rfTWWJzyneS4_9I',
  bundle: [
    'UFFSU1RVVldYWVpbfZoC8xopXqZUf4ED7G_2Vo1qgqB0XqwVNYLAXGtVM-0Dk3UxRDKcl8mmKbhN',
    'qMdmEOLlECfBKbYBpjtHjGOZnIvQyLsXY2DXwTzTZV0fQltPY_nDHIWDiO4YGTHWS01Vm3Rd80sS',
    'M7kg2NhOjuoBvNUeiqgdW7gj1UhTjsa6jSnJObxTRV1S8Ry3fFCExVXZAk2HOFG5AsyrnSiC_Eu2',
    '4T6a8BFMnwtFRPx2X9pClmZz0sK6F2HkIYjKUCuF4YLnulwmMNCE9CzSBAH5TpjeSf2Z2RJxGA17',
    'OseIbBJOumBxj7SoqnOtpDFjbfVifuUwAKTw_De7aPlGHx-hJC_WN4ZWAUFp6HuA0lEhn8eeuS6f',
    'CTU76v0cByvAlNn-9vs-wH9-229b8QtCloceGuxhY9LOJd6HDaRPf60kT5QhDFv8cgJ6kDwC0Vps',
    '8hqPuPtECIfU',
  ].join(''),
  escrow: {
    enc: 'BKknGcYZXVCFEE9GmouYFNWDj_crYFAeLERm5eZ7MlrJhTbXthoa9LeOW3-VHAkAvoY8QDzmXJv8uTgmVyItGMQ',
    ct: 'YXUMHIVQqN3rrFn0LkSzxUlgl39WIJvtnkUku0MKdw0',
  },
  label: {
    enc: 'BKknGcYZXVCFEE9GmouYFNWDj_crYFAeLERm5eZ7MlrJhTbXthoa9LeOW3-VHAkAvoY8QDzmXJv8uTgmVyItGMQ',
    ct: '37hDkth3iJg7eBVKNB0sH2_cE40sbHllsvx82p5Wx2eLL3HO6x2g',
  },
  labelText: 'Board review – Q3 ✓',
  ownerTitle: {
    enc: 'BKknGcYZXVCFEE9GmouYFNWDj_crYFAeLERm5eZ7MlrJhTbXthoa9LeOW3-VHAkAvoY8QDzmXJv8uTgmVyItGMQ',
    ct: 'ZSQNm_BYUfFmdLqsTyHNWcVidZD2NR4UzZ9GyVwnJ-OvF5bbEa0gyVwKz1oFWaxq',
  },
  ownerTitleText: 'Quarterly plan – déjà vu.pdf',
  editBodySha256:
    'b5b55dfbfe9c5f2c1eae566e97787f7fd79d85969ec663ce9eecfa6d0b888921',
} as const;

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function checkOf(promise: Promise<unknown>): Promise<LinkCheck> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(LinkVerificationError);
  return (error as LinkVerificationError).check;
}

describe('link secret derivations', () => {
  test('match the known answers', async () => {
    const derived = await deriveLinkSecrets(SECRET, RELIC);
    expect(derived.linkId).toBe(KAT.linkId);
    expect(toHex(derived.linkAuth)).toBe(KAT.linkAuth);
    expect(derived.linkVerifier).toBe(KAT.linkVerifier);
    expect(derived.linkKek.extractable).toBe(false);
    expect(derived.linkKek.algorithm.name).toBe('AES-GCM');
  });

  test('refuse a secret of the wrong length', async () => {
    await expect(deriveLinkSecrets(new Uint8Array(32), RELIC)).rejects.toThrow(
      '16 bytes'
    );
  });

  test('a link proof round-trips and anything else is refused', async () => {
    const { linkId, linkAuth } = await deriveLinkSecrets(SECRET, RELIC);
    const header = encodeLinkProof(linkId, linkAuth);
    expect(header).toBe(
      `${KAT.linkId}.${Buffer.from(KAT.linkAuth, 'hex').toString('base64url')}`
    );
    expect(parseLinkProof(header)).toEqual({ linkId, linkAuth });
    for (const bad of [
      '',
      KAT.linkId,
      `${header}x`,
      header.toUpperCase(),
      `${header.slice(0, -1)}B`,
    ]) {
      expect(parseLinkProof(bad)).toBeUndefined();
    }
  });
});

describe('link bundle', () => {
  const binding = {
    relicId: RELIC,
    linkId: KAT.linkId,
    ownerIdentityId: KAT.ownerIdentityId,
  };

  test('the frozen bundle opens to the known keys', async () => {
    const { linkKek } = await deriveLinkSecrets(SECRET, RELIC);
    const keys = await decryptLinkBundle({
      ...binding,
      kek: linkKek,
      bundle: KAT.bundle,
    });
    expect(encodeBase64url(keys.kemPublicKey)).toBe(KAT.kemPublicKey);
    expect(encodeBase64url(keys.sigPublicKey)).toBe(KAT.sigPublicKey);
    expect(keys.kem.privateKey.extractable).toBe(false);
    expect(keys.sig.privateKey.extractable).toBe(false);
  });

  test('another owner, relik, link or secret cannot open it', async () => {
    const own = await deriveLinkSecrets(SECRET, RELIC);
    const otherSecret = await deriveLinkSecrets(generateLinkSecret(), RELIC);
    const otherRelic = await deriveLinkSecrets(SECRET, OTHER_RELIC);
    const attempts = [
      { ...binding, ownerIdentityId: OTHER_ID, kek: own.linkKek },
      { ...binding, relicId: OTHER_RELIC, kek: own.linkKek },
      { ...binding, kek: otherRelic.linkKek },
      { ...binding, linkId: OTHER_ID, kek: own.linkKek },
      { ...binding, kek: otherSecret.linkKek },
    ];
    for (const attempt of attempts) {
      await expect(
        decryptLinkBundle({ ...attempt, bundle: KAT.bundle })
      ).rejects.toBeInstanceOf(LinkBundleError);
    }
  });

  test('new keys seal and open, and unwrap what was wrapped to the link', async () => {
    const { linkKek } = await deriveLinkSecrets(SECRET, RELIC);
    const made = await generateIdentityKeys();
    const bundle = await encryptLinkBundle({
      ...binding,
      kek: linkKek,
      keys: made,
    });
    const opened = await decryptLinkBundle({
      ...binding,
      kek: linkKek,
      bundle,
    });
    expect(opened.kemPublicKey).toEqual(made.kemPublicKey);
    const key = crypto.getRandomValues(new Uint8Array(16));
    const wrap = await wrapVersionKey({
      recipientPublicKey: made.kemPublicKey,
      relicId: RELIC,
      version: 2,
      key,
    });
    expect(
      await unwrapVersionKey({
        recipient: opened.recipient,
        relicId: RELIC,
        version: 2,
        enc: wrap.enc,
        ct: wrap.ct,
      })
    ).toEqual(key);
  });
});

/** The owner the frozen seals were made to. */
const sealOwner = () =>
  inviteRecipient(
    Buffer.from(KAT.kemPrivateScalar, 'base64url'),
    Buffer.from(KAT.kemPublicKey, 'base64url')
  );

describe('link escrow', () => {
  test('the frozen escrow opens to the secret', async () => {
    const secret = await openLinkEscrow({
      recipient: await sealOwner(),
      relicId: RELIC,
      linkId: KAT.linkId,
      escrow: KAT.escrow,
    });
    expect(secret).toEqual(SECRET);
  });

  test('another relik, link or recipient cannot open it', async () => {
    const other = await generateIdentityKeys();
    const sealedForOther = await sealLinkEscrow({
      secret: SECRET,
      relicId: RELIC,
      ownerKemPublicKey: other.kemPublicKey,
    });
    const recipient = await sealOwner();
    for (const attempt of [
      { relicId: OTHER_RELIC, linkId: KAT.linkId, escrow: KAT.escrow },
      { relicId: RELIC, linkId: OTHER_ID, escrow: KAT.escrow },
      { relicId: RELIC, linkId: KAT.linkId, escrow: sealedForOther },
    ]) {
      await expect(
        openLinkEscrow({ recipient, ...attempt })
      ).rejects.toBeInstanceOf(OwnerSealError);
    }
  });
});

/** A recipient that is not the owner of the frozen seals. */
async function stranger() {
  const other = await generateIdentityKeys();
  const { d } = await crypto.subtle.exportKey('jwk', other.kem.privateKey);
  return inviteRecipient(
    Buffer.from(d as string, 'base64url'),
    other.kemPublicKey
  );
}

describe('link label', () => {
  const at = { relicId: RELIC, linkId: KAT.linkId, label: KAT.label };

  test('the frozen label opens for the owner', async () => {
    expect(await openLinkLabel({ ...at, recipient: await sealOwner() })).toBe(
      KAT.labelText
    );
  });

  test('another owner, relik or link cannot open it', async () => {
    const recipient = await sealOwner();
    for (const attempt of [
      { ...at, recipient: await stranger() },
      { ...at, recipient, relicId: OTHER_RELIC },
      { ...at, recipient, linkId: OTHER_ID },
    ]) {
      await expect(openLinkLabel(attempt)).rejects.toBeInstanceOf(
        OwnerSealError
      );
    }
  });

  test('is 1 to 64 UTF-8 bytes with no control characters', async () => {
    const owner = await generateIdentityKeys();
    const seal = (label: string) =>
      sealLinkLabel({
        label,
        relicId: RELIC,
        linkId: KAT.linkId,
        ownerKemPublicKey: owner.kemPublicKey,
      });
    await seal('é'.repeat(32));
    for (const bad of ['', `${'é'.repeat(32)}a`, 'a\nb', 'a\u0085']) {
      await expect(seal(bad)).rejects.toThrow('a link name is');
    }
  });
});

describe('owner title', () => {
  const at = { relicId: RELIC, ownerTitle: KAT.ownerTitle };

  test('the frozen title opens for the owner', async () => {
    expect(await openOwnerTitle({ ...at, recipient: await sealOwner() })).toBe(
      KAT.ownerTitleText
    );
  });

  test('another owner or relik cannot open it', async () => {
    for (const attempt of [
      { ...at, recipient: await stranger() },
      { ...at, recipient: await sealOwner(), relicId: OTHER_RELIC },
    ]) {
      await expect(openOwnerTitle(attempt)).rejects.toBeInstanceOf(
        OwnerSealError
      );
    }
  });

  test('holds what a public title may hold, and no more', async () => {
    const owner = await generateIdentityKeys();
    const seal = (title: string) =>
      sealOwnerTitle({
        title,
        relicId: RELIC,
        ownerKemPublicKey: owner.kemPublicKey,
      });
    await seal('🜚'.repeat(128));
    for (const bad of ['', '🜚'.repeat(129), ' padded', 'a\u202eb']) {
      await expect(seal(bad)).rejects.toThrow('not a storable title');
    }
  });
});

describe('edit_publish body hash', () => {
  const request = {
    base_version: 3,
    renderer_class: 'document',
    declared_size_bytes: 1024,
    declared_ciphertext_bytes: 1100,
  };

  test('covers the request without its statement and signature', async () => {
    expect(await editPublishBodySha256(request)).toBe(KAT.editBodySha256);
    expect(
      await editPublishBodySha256({
        ...request,
        statement: { body_sha256: KAT.editBodySha256 },
        identity_signature: 'x',
      })
    ).toBe(KAT.editBodySha256);
    expect(
      await editPublishBodySha256({ ...request, base_version: 4 })
    ).not.toBe(KAT.editBodySha256);
  });
});

// --- Statements -----------------------------------------------------------

interface Party {
  readonly keys: IdentityKeys;
  readonly identity: {
    readonly identityId: string;
    readonly kemPublicKey: Uint8Array;
    readonly sigPublicKey: Uint8Array;
  };
}

async function party(): Promise<Party> {
  const keys = await generateIdentityKeys();
  return { keys, identity: keys };
}

function sign<K extends StatementKind>(
  keys: Pick<BundledKeyPairs, 'sig'>,
  kind: K,
  statement: StatementMap[K]
): Promise<string> {
  return signStatement(
    async (bytes) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          keys.sig.privateKey,
          Uint8Array.from(bytes).buffer as ArrayBuffer
        )
      ),
    statementBytes(kind, statement)
  );
}

const AT = 1_767_225_600_000;
const owner = await party();
const link = await generateIdentityKeys();
const deviceKeys = await generateIdentityKeys();
const deviceId = await deviceIdOf(
  deviceKeys.kemPublicKey,
  deviceKeys.sigPublicKey
);

const certStatement: StatementMap['device_cert'] = {
  at: AT - 1000,
  device_fingerprint_typed: await deviceFingerprint(deviceId),
  device_id: deviceId,
  kem_public_key: encodeBase64url(deviceKeys.kemPublicKey),
  label: 'Mac mini',
  not_after: AT + 1_000_000,
  owner_identity_id: owner.identity.identityId,
  sig_public_key: encodeBase64url(deviceKeys.sigPublicKey),
};

async function device(
  over: Partial<DevicePublicJSON> = {},
  signer: Party = owner
): Promise<DevicePublicJSON> {
  return {
    device_id: deviceId,
    owner_identity_id: owner.identity.identityId,
    kem_public_key: certStatement.kem_public_key,
    sig_public_key: certStatement.sig_public_key,
    label: 'Mac mini',
    backend: 'file',
    not_after: certStatement.not_after,
    certified_at: new Date(certStatement.at).toISOString(),
    revoked_at: null,
    cert: {
      statement: { ...certStatement },
      identity_signature: await sign(signer.keys, 'device_cert', certStatement),
    },
    ...over,
  };
}

function grantStatement(
  over: Partial<StatementMap['link_grant']> = {}
): StatementMap['link_grant'] {
  return {
    at: AT,
    expires_at: null,
    kem_public_key: encodeBase64url(link.kemPublicKey),
    level: 'comment',
    link_id: KAT.linkId,
    owner_identity_id: owner.identity.identityId,
    relic_id: RELIC,
    sig_public_key: encodeBase64url(link.sigPublicKey),
    signer_id: owner.identity.identityId,
    versions: [1],
    ...over,
  };
}

async function byOwner(
  statement: StatementMap['link_grant']
): Promise<SignedOwnerStatementJSON> {
  return {
    statement: { ...statement },
    signature: await sign(owner.keys, 'link_grant', statement),
    signer: { kind: 'identity' },
  };
}

async function byDevice(
  statement: StatementMap['link_grant'],
  over: Partial<DevicePublicJSON> = {}
): Promise<SignedOwnerStatementJSON> {
  return {
    statement: { ...statement },
    signature: await sign(deviceKeys, 'link_grant', statement),
    signer: { kind: 'device', device: await device(over) },
  };
}

async function levelStatement(
  over: Partial<StatementMap['access_level']> = {},
  signer: Party = owner
) {
  const statement: StatementMap['access_level'] = {
    at: AT + 1,
    level: 'edit',
    owner_identity_id: owner.identity.identityId,
    relic_id: RELIC,
    subject_id: KAT.linkId,
    subject_kind: 'link',
    ...over,
  };
  return {
    statement: { ...statement },
    identity_signature: await sign(signer.keys, 'access_level', statement),
  };
}

async function revocationByOwner(
  over: Partial<StatementMap['link_revocation']> = {}
): Promise<SignedOwnerStatementJSON> {
  const statement: StatementMap['link_revocation'] = {
    at: AT + 5,
    link_id: KAT.linkId,
    owner_identity_id: owner.identity.identityId,
    relic_id: RELIC,
    signer_id: owner.identity.identityId,
    ...over,
  };
  return {
    statement: { ...statement },
    signature: await sign(owner.keys, 'link_revocation', statement),
    signer: { kind: 'identity' },
  };
}

async function deviceRevocation(at: number) {
  const statement: StatementMap['device_revocation'] = {
    at,
    device_id: deviceId,
    owner_identity_id: owner.identity.identityId,
  };
  return {
    statement: { ...statement },
    identity_signature: await sign(owner.keys, 'device_revocation', statement),
  };
}

const context = {
  owner: owner.identity,
  relicId: RELIC,
  linkId: KAT.linkId,
  now: AT + 10,
};

describe('verifyLinkGrant', () => {
  test('accepts an owner-signed edit link and reports its level', async () => {
    const statement = grantStatement({ level: 'edit', expires_at: AT + 100 });
    const verified = await verifyLinkGrant({
      ...context,
      grant: await byOwner(statement),
      linkKeys: link,
    });
    expect(verified).toEqual({ statement, level: 'edit' });
  });

  test('accepts a device-signed comment link', async () => {
    const statement = grantStatement({ signer_id: deviceId });
    const verified = await verifyLinkGrant({
      ...context,
      grant: await byDevice(statement),
    });
    expect(verified.level).toBe('comment');
  });

  test('refuses a device-signed edit link, however it names its signer', async () => {
    const honest = grantStatement({ level: 'edit', signer_id: deviceId });
    expect(
      await checkOf(
        verifyLinkGrant({ ...context, grant: await byDevice(honest) })
      )
    ).toBe('edit_signer');
    const posing = grantStatement({ level: 'edit' });
    expect(
      await checkOf(
        verifyLinkGrant({ ...context, grant: await byDevice(posing) })
      )
    ).toBe('signer');
    expect(
      await checkOf(
        verifyLinkGrant({
          ...context,
          grant: {
            ...(await byDevice(posing)),
            signer: { kind: 'identity' },
          },
        })
      )
    ).toBe('signature');
  });

  test('a stored level replaces the grant level, but never raises a machine link to edit', async () => {
    const owned = await byOwner(grantStatement({ level: 'view' }));
    const raised = await verifyLinkGrant({
      ...context,
      grant: owned,
      levelStatement: await levelStatement(),
    });
    expect(raised.level).toBe('edit');
    const machine = await byDevice(grantStatement({ signer_id: deviceId }));
    expect(
      await checkOf(
        verifyLinkGrant({
          ...context,
          grant: machine,
          levelStatement: await levelStatement(),
        })
      )
    ).toBe('edit_signer');
  });

  test('refuses a level statement the owner did not sign for this link', async () => {
    const grant = await byOwner(grantStatement());
    const other = await party();
    for (const levels of [
      await levelStatement({}, other),
      await levelStatement({ subject_id: OTHER_ID }),
      await levelStatement({ subject_kind: 'invite' }),
      await levelStatement({ relic_id: OTHER_RELIC }),
    ]) {
      expect(
        await checkOf(
          verifyLinkGrant({ ...context, grant, levelStatement: levels })
        )
      ).toBe('level');
    }
  });

  test('refuses another relik, owner or link', async () => {
    const grant = await byOwner(grantStatement());
    const other = await party();
    expect(
      await checkOf(
        verifyLinkGrant({ ...context, relicId: OTHER_RELIC, grant })
      )
    ).toBe('relic');
    expect(
      await checkOf(
        verifyLinkGrant({ ...context, owner: other.identity, grant })
      )
    ).toBe('owner');
    expect(
      await checkOf(verifyLinkGrant({ ...context, linkId: OTHER_ID, grant }))
    ).toBe('link');
  });

  test('refuses owner keys that do not hash to the owner identity', async () => {
    const forger = await party();
    const statement = grantStatement();
    const forged: SignedOwnerStatementJSON = {
      statement: { ...statement },
      signature: await sign(forger.keys, 'link_grant', statement),
      signer: { kind: 'identity' },
    };
    expect(
      await checkOf(
        verifyLinkGrant({
          ...context,
          owner: {
            ...owner.identity,
            sigPublicKey: forger.identity.sigPublicKey,
          },
          grant: forged,
        })
      )
    ).toBe('owner');
  });

  test('refuses a changed statement and keys that are not the bundle keys', async () => {
    const grant = await byOwner(grantStatement());
    expect(
      await checkOf(
        verifyLinkGrant({
          ...context,
          grant: {
            ...grant,
            statement: { ...grant.statement, versions: [1, 2] },
          },
        })
      )
    ).toBe('signature');
    expect(
      await checkOf(
        verifyLinkGrant({ ...context, grant, linkKeys: owner.identity })
      )
    ).toBe('keys');
  });

  test('refuses a link at or past its expiry', async () => {
    const grant = await byOwner(grantStatement({ expires_at: AT + 10 }));
    expect(await checkOf(verifyLinkGrant({ ...context, grant }))).toBe(
      'expired'
    );
  });

  test('refuses a link with a verified revocation, and ignores one that does not verify', async () => {
    const grant = await byOwner(grantStatement());
    const revocation = await revocationByOwner();
    expect(
      await checkOf(verifyLinkGrant({ ...context, grant, revocation }))
    ).toBe('revoked');
    const other = await revocationByOwner({ link_id: OTHER_ID });
    expect(
      (await verifyLinkGrant({ ...context, grant, revocation: other })).level
    ).toBe('comment');
    expect(
      await verifyLinkRevocation({
        ...context,
        revocation: { ...revocation, signature: grant.signature },
      })
    ).toBeUndefined();
  });

  test('a device certificate must be the owner’s and unexpired at signing', async () => {
    const statement = grantStatement({ signer_id: deviceId });
    const other = await party();
    const foreign = await device({}, other);
    expect(
      await checkOf(
        verifyLinkGrant({
          ...context,
          grant: await byDevice(statement, { cert: foreign.cert }),
        })
      )
    ).toBe('certificate');
    const late = grantStatement({
      signer_id: deviceId,
      at: certStatement.not_after,
    });
    expect(
      await checkOf(
        verifyLinkGrant({ ...context, grant: await byDevice(late) })
      )
    ).toBe('certificate');
  });

  test('a revoked device’s link stands only when signed before the revocation', async () => {
    const grant = async (at: number) =>
      byDevice(grantStatement({ signer_id: deviceId }), {
        revoked_at: new Date(at).toISOString(),
        revocation: await deviceRevocation(at),
      });
    expect(
      (await verifyLinkGrant({ ...context, grant: await grant(AT + 1) })).level
    ).toBe('comment');
    expect(
      await checkOf(verifyLinkGrant({ ...context, grant: await grant(AT) }))
    ).toBe('device_revoked');
    expect(
      await checkOf(
        verifyLinkGrant({
          ...context,
          grant: await byDevice(grantStatement({ signer_id: deviceId }), {
            revoked_at: new Date(AT + 1).toISOString(),
          }),
        })
      )
    ).toBe('device_revoked');
  });
});

describe('verifyLinkJoin', () => {
  test('needs both the link key and the joining identity', async () => {
    const editor = await party();
    const statement: StatementMap['link_join'] = {
      at: AT,
      identity_id: editor.identity.identityId,
      link_id: KAT.linkId,
      relic_id: RELIC,
    };
    const join = {
      statement: { ...statement },
      link_signature: await sign(link, 'link_join', statement),
      identity_signature: await sign(editor.keys, 'link_join', statement),
    };
    const input = {
      join,
      linkSigPublicKey: link.sigPublicKey,
      identity: editor.identity,
      relicId: RELIC,
      linkId: KAT.linkId,
    };
    expect(await verifyLinkJoin(input)).toEqual(statement);
    for (const broken of [
      { ...join, link_signature: join.identity_signature },
      { ...join, identity_signature: join.link_signature },
    ]) {
      expect(await checkOf(verifyLinkJoin({ ...input, join: broken }))).toBe(
        'signature'
      );
    }
    expect(
      await checkOf(verifyLinkJoin({ ...input, identity: owner.identity }))
    ).toBe('signer');
    expect(await checkOf(verifyLinkJoin({ ...input, linkId: OTHER_ID }))).toBe(
      'link'
    );
  });
});

describe('editor block', () => {
  const statement: StatementMap['editor_block'] = {
    at: AT,
    identity_id: OTHER_ID,
    owner_identity_id: owner.identity.identityId,
    relic_id: RELIC,
  };
  const check = (block: SignedOwnerStatementJSON) =>
    verifyEditorBlock({ block, owner: owner.identity, relicId: RELIC });

  test('verifies from the owner or an owner device', async () => {
    expect(
      await check({
        statement: { ...statement },
        signature: await sign(owner.keys, 'editor_block', statement),
        signer: { kind: 'identity' },
      })
    ).toEqual(statement);
    expect(
      await check({
        statement: { ...statement },
        signature: await sign(deviceKeys, 'editor_block', statement),
        signer: { kind: 'device', device: await device() },
      })
    ).toEqual(statement);
  });

  test('is ignored for another relik or from anyone else', async () => {
    const other = await party();
    const elsewhere = { ...statement, relic_id: OTHER_RELIC };
    for (const block of [
      {
        statement: { ...elsewhere },
        signature: await sign(owner.keys, 'editor_block', elsewhere),
      },
      {
        statement: { ...statement },
        signature: await sign(other.keys, 'editor_block', statement),
      },
    ]) {
      expect(
        await check({ ...block, signer: { kind: 'identity' } })
      ).toBeUndefined();
    }
  });

  const restoreLevel = async (at: number) => ({
    kind: 'access_level' as const,
    ...(await levelStatement({
      at,
      level: 'view',
      subject_kind: 'identity',
      subject_id: OTHER_ID,
    })),
  });
  const restoreGrant = async (at: number, signer: Party = owner) => {
    const grant: StatementMap['grant'] = {
      at,
      fingerprint_typed: '0'.repeat(32),
      grantee_email: 'ada@example.com',
      grantee_identity_id: OTHER_ID,
      owner_identity_id: owner.identity.identityId,
      relic_id: RELIC,
      versions: [1],
    };
    return {
      kind: 'grant' as const,
      statement: { ...grant },
      identity_signature: await sign(signer.keys, 'grant', grant),
    };
  };
  const restoredAt = async (restore: SignedStatementJSON) =>
    verifyEditorRestore({
      restore,
      owner: owner.identity,
      relicId: RELIC,
      identityId: OTHER_ID,
    });
  const blocked = advanceRosterFloor({}, { blocks: { [OTHER_ID]: AT } });
  const admits = (
    floor: RosterFloor,
    sealedAt: number,
    ...restores: (number | undefined)[]
  ) =>
    editorAdmits(
      floor.blocks?.[OTHER_ID],
      sealedAt,
      restores.filter((at) => at !== undefined)
    );

  test('refuses a blocked editor’s seal at or after the block', () => {
    expect(admits(blocked, AT - 1)).toBe(true);
    expect(admits(blocked, AT)).toBe(false);
    expect(admits(blocked, AT + 1)).toBe(false);
    expect(editorAdmits(blocked.blocks?.['cd'.repeat(32)], AT + 1)).toBe(true);
  });

  test('admits seals once the owner adds the person back', async () => {
    for (const restore of [
      await restoreLevel(AT + 7),
      await restoreGrant(AT + 7),
    ]) {
      const at = await restoredAt(restore);
      expect(at).toBe(AT + 7);
      expect(admits(blocked, AT + 6, at)).toBe(false);
      expect(admits(blocked, AT + 7, at)).toBe(true);
      expect(admits(blocked, AT + 8, at)).toBe(true);
    }
    // A statement from before the block, or made with it, lifts nothing.
    for (const early of [AT - 1, AT]) {
      expect(
        admits(blocked, AT + 8, await restoredAt(await restoreLevel(early)))
      ).toBe(false);
    }
  });

  test('refuses again after a second block, which an older answer cannot hide', async () => {
    const at = await restoredAt(await restoreLevel(AT + 7));
    const again = advanceRosterFloor(blocked, {
      blocks: { [OTHER_ID]: AT + 9 },
    });
    expect(admits(again, AT + 10, at)).toBe(false);
    // The service now serves only the first block and the restore that lifted it.
    const replayed = advanceRosterFloor(again, {
      blocks: { [OTHER_ID]: AT },
    });
    expect(replayed.blocks).toEqual({ [OTHER_ID]: AT + 9 });
    expect(admits(replayed, AT + 10, at)).toBe(false);
    expect(
      admits(replayed, AT + 12, await restoredAt(await restoreLevel(AT + 11)))
    ).toBe(true);
  });

  test('takes a restore only from the owner, for this person and relik', async () => {
    const good = await restoreLevel(AT + 7);
    for (const bad of [
      await restoreGrant(AT + 7, await party()),
      {
        kind: 'access_level' as const,
        ...(await levelStatement({ subject_kind: 'link' })),
      },
      { ...good, kind: 'revocation' as const },
    ]) {
      expect(await restoredAt(bad)).toBeUndefined();
    }
    for (const other of [
      { identityId: KAT.linkId },
      { relicId: OTHER_RELIC },
    ]) {
      expect(
        await verifyEditorRestore({
          restore: good,
          owner: owner.identity,
          relicId: RELIC,
          identityId: OTHER_ID,
          ...other,
        })
      ).toBeUndefined();
    }
  });
});

describe('statement rules', () => {
  test('a link that expires must expire after it was made', () => {
    expect(() =>
      parseStatement('link_grant', grantStatement({ expires_at: AT }))
    ).toThrow('range');
  });

  test('a level is view, comment or edit', () => {
    expect(() =>
      parseStatement('link_grant', { ...grantStatement(), level: 'owner' })
    ).toThrow('format');
  });
});

describe('roster floor link marks', () => {
  test('follow the grant rules', () => {
    const floor = advanceRosterFloor(
      {},
      { links: { a: { at: 5, revoked: true } } }
    );
    expect(floor.links).toEqual({ a: { at: 5, revoked: true } });
    expect(
      advanceRosterFloor(floor, { links: { a: { at: 5, revoked: false } } })
        .links
    ).toEqual({ a: { at: 5, revoked: true } });
    const live = advanceRosterFloor(
      {},
      { links: { a: { at: 9, revoked: false } } }
    );
    expect(() =>
      advanceRosterFloor(live, { links: { a: { at: 8, revoked: false } } })
    ).toThrow(RosterStaleError);
  });
});

describe('share link fragment', () => {
  test('round-trips the secret, its entry and its phrase', () => {
    const url = linkUrl('https://relik.link/', RELIC, SECRET, 'docs/a.md');
    expect(url).toBe(
      `https://relik.link/${RELIC}#${encodeLinkFragment(SECRET)}/docs/a.md`
    );
    expect(encodeLinkFragment(SECRET)).toMatch(/^s1[A-Za-z0-9_-]{22}$/);
    const hash = new URL(url).hash;
    expect(isLinkFragment(hash)).toBe(true);
    expect(parseLinkFragment(hash)).toEqual({
      secret: SECRET,
      entry: 'docs/a.md',
    });
    expect(mnemonicToKey(keyToMnemonic(SECRET))).toEqual(SECRET);
  });

  test('is never read as a content key, nor a content key as a secret', () => {
    const content = new URL(relicUrl('https://relik.link', RELIC, SECRET)).hash;
    expect(isLinkFragment(content)).toBe(false);
    expect(() => parseFragment(encodeLinkFragment(SECRET))).toThrow(
      'format version: "s1"'
    );
    expect(() => parseLinkFragment(content)).toThrow('format version: "r1"');
    expect(() =>
      parseLinkFragment(encodeLinkFragment(SECRET).slice(0, -1))
    ).toThrow('must be 24 characters');
  });
});
