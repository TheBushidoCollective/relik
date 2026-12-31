/**
 * Who is asking a private relic for something, and what each way of asking lets
 * them do (`docs/plans/sharing-links` D4). A publish token, an owner device, a
 * signed-in identity and a share link each contribute their own fact. One fact
 * must satisfy both the level and the version; facts are never merged.
 */

import {
  type AccessLevel,
  LINK_PROOF_HEADER,
  linkVerifierOf,
  parseLinkProof,
  type SealAuthorityJSON,
  type SignedStatementBody,
  type SignedStatementJSON,
} from '@relic/format/private';
import { ProblemError } from '../problems.ts';
import type { IdentityRecord, InviteRow, LinkRow, RelicRow } from '../store.ts';
import {
  claimedInvitations,
  committedLink,
  grantCovers,
  isDeleted,
  ownerRecord,
  publishTokenOk,
  readableVersions,
  type AccessRole,
  sharingAllowed,
  standingOf,
} from './access.ts';
import { type PrivateEnv, sameString } from './context.ts';
import { currentIdentity } from './identity.ts';

export type Level = AccessLevel | 'owner';

export const LEVEL_RANK: Readonly<Record<Level, number>> = {
  view: 0,
  comment: 1,
  edit: 2,
  owner: 3,
};

export interface Fact {
  readonly level: Level;
  readonly versions: 'all' | readonly number[];
  readonly via: 'publish_token' | 'identity' | 'link';
}

/** The owner's stored level for a link, or the level it was made with. */
export function linkLevel(link: LinkRow): AccessLevel {
  return link.level?.level ?? (link.statement['level'] as AccessLevel);
}

export interface Caller {
  readonly facts: readonly Fact[];
  /** Whether the owner has editing switched on: an `edit` fact may only then write. */
  readonly editing: boolean;
  /** Every version some fact at `need` or above covers. Refuses when no fact reaches `need`. */
  reach(need: Level): 'all' | readonly number[];
  /** Refuses unless one fact covers `version` at `need` or above. */
  require(need: Level, version: number): void;
  /** Whether some fact reaches `need`. */
  atLeast(need: Level): boolean;
}

/**
 * The link a request proves it holds, or the refusal. Undefined when the
 * request carries no proof. The header is never logged.
 */
export async function provenLink(
  env: PrivateEnv,
  row: RelicRow,
  request: Request
): Promise<LinkRow | undefined> {
  const header = request.headers.get(LINK_PROOF_HEADER);
  if (header === null) return undefined;
  const proof = parseLinkProof(header);
  const link =
    proof === undefined || row.access !== 'private'
      ? undefined
      : await committedLink(env, row, proof.linkId);
  if (
    proof === undefined ||
    link === undefined ||
    !sameString(link.verifier, linkVerifierOf(proof.linkAuth))
  ) {
    throw new ProblemError('link_not_found', { relic_id: row.id });
  }
  if (link.revokedAt !== undefined) {
    throw new ProblemError('link_revoked', { relic_id: row.id });
  }
  if (link.expiresAt !== undefined && link.expiresAt <= env.now) {
    throw new ProblemError('link_expired', { relic_id: row.id });
  }
  return link;
}

/** What lets an identity that is not the owner publish a version. */
export interface EditorStanding {
  /** The owner-signed facts, stored with the seal for readers to check. */
  readonly authority: SealAuthorityJSON;
  /** The earliest time the seal may carry: no fact in the authority is later. */
  readonly notBefore: number;
  /** The seal is dated before this: the end of the link it is made through. */
  readonly notAfter?: number | undefined;
}

function signed(item: {
  readonly statement: Record<string, unknown>;
  readonly identitySignature: string;
}): SignedStatementBody {
  return {
    statement: item.statement,
    identity_signature: item.identitySignature,
  };
}

/**
 * For an identity the owner removed from editing: whether it was added back,
 * and with which statement. `undefined` is an identity still blocked, `null`
 * one that never was.
 */
export async function editorRestore(
  env: PrivateEnv,
  row: RelicRow,
  identityId: string
): Promise<SignedStatementJSON | null | undefined> {
  const block = row.editorBlocks?.[identityId];
  if (block === undefined) return null;
  const grant = await env.store.getGrant(row.id, identityId);
  if (grant === undefined || grant.revokedAt !== undefined) return undefined;
  // Only a level adds someone back to editing: it names no address, so every
  // reader of their version, a link holder too, can be shown it. Both times are
  // the owner's, so the service's own clock does not enter.
  const { level } = grant;
  return level !== undefined &&
    Number(level.statement['at']) > Number(block.statement['at'])
    ? { kind: 'access_level', ...signed(level) }
    : undefined;
}

/**
 * What lets `identityId` publish (sharing-links D4 and D8): the owner's `edit`
 * level on their grant, or membership of a live `edit` link the request proves.
 * An identity the owner removed needs adding back first. The owner publishes on
 * their own and has no standing here.
 */
export async function editorStanding(
  env: PrivateEnv,
  row: RelicRow,
  identityId: string,
  request: Request
): Promise<EditorStanding | undefined> {
  const restore = await editorRestore(env, row, identityId);
  if (restore === undefined) return undefined;
  const restored = restore === null ? {} : { restored_by: restore };
  const latest = (...statements: (Record<string, unknown> | undefined)[]) =>
    Math.max(
      0,
      ...[...statements, restore?.statement].map((s) => Number(s?.['at'] ?? 0))
    );

  const grant = await env.store.getGrant(row.id, identityId);
  if (
    grant !== undefined &&
    grant.revokedAt === undefined &&
    grant.level?.level === 'edit'
  ) {
    return {
      authority: {
        kind: 'identity',
        level_statement: signed(grant.level),
        ...restored,
      },
      notBefore: latest(grant.level.statement),
    };
  }

  const link = await provenLink(env, row, request);
  const member = link?.members.find((m) => m.identityId === identityId);
  if (
    link === undefined ||
    member === undefined ||
    linkLevel(link) !== 'edit' ||
    link.signerKind !== 'identity'
  ) {
    return undefined;
  }
  return {
    authority: {
      kind: 'link',
      link: {
        statement: link.statement,
        signature: link.signature,
        signer_kind: 'identity',
      },
      level_statement: link.level === undefined ? null : signed(link.level),
      join: {
        statement: member.statement,
        link_signature: member.linkSignature,
        identity_signature: member.identitySignature,
      },
      ...restored,
    },
    notBefore: latest(link.statement, link.level?.statement, member.statement),
    notAfter: link.expiresAt,
  };
}

/** Sealed, undeleted versions a link's wraps open. */
export async function linkVersions(
  env: PrivateEnv,
  row: RelicRow,
  link: LinkRow
): Promise<number[]> {
  const wrapped = (await env.store.listWraps(row.id))
    .filter((wrap) => wrap.recipientKeyId === link.kemKeyId)
    .map((wrap) => wrap.version)
    .filter(
      (version) =>
        version <= (row.sealedVersion ?? 0) &&
        !isDeleted(row, version) &&
        grantCovers(link, version)
    )
    .sort((a, b) => a - b);
  const sealed = await Promise.all(
    wrapped.map((version) => env.store.getSeal(row.id, version))
  );
  return wrapped.filter((_, i) => sealed[i] !== undefined);
}

/** A grant or invitation that gives a level, and the versions it gives it on. */
export interface LevelSource {
  readonly level: Level;
  readonly covers: (version: number) => boolean;
}

export interface IdentityStanding {
  readonly role: AccessRole;
  /** The highest level any source gives. Null when the standing grants nothing. */
  readonly level: Level | null;
  /** Kept apart: a level on one version says nothing about another. */
  readonly sources: readonly LevelSource[];
}

/** A claimed invitation the owner has not confirmed is capped at `comment`. */
function claimSource(claim: InviteRow): LevelSource {
  return {
    level: claim.level?.level === 'view' ? 'view' : 'comment',
    covers: (version) =>
      claim.versions.includes(version) &&
      claim.claimWraps?.some((wrap) => wrap.version === version) === true,
  };
}

/** What a signed-in identity's own standing lets it do. */
export async function identityStanding(
  env: PrivateEnv,
  row: RelicRow,
  owner: IdentityRecord,
  me: IdentityRecord
): Promise<IdentityStanding> {
  const standing = await standingOf(env, row, owner, me);
  const sources: LevelSource[] = [];
  if (standing.role === 'owner') {
    sources.push({ level: 'owner', covers: () => true });
  } else if (standing.role === 'recovery') {
    sources.push({ level: 'comment', covers: () => true });
  } else if (standing.role === 'grantee' || standing.role === 'invited') {
    const { grant } = standing;
    if (grant !== undefined) {
      sources.push({
        level: grant.level?.level ?? 'comment',
        covers: (version) => grantCovers(grant, version),
      });
    }
    // A grantee keeps what the invitations they claimed give.
    const { live } = await claimedInvitations(env, row, me.identityId);
    sources.push(...live.map(claimSource));
  }
  let level: Level | null = null;
  for (const source of sources) {
    if (level === null || LEVEL_RANK[source.level] > LEVEL_RANK[level]) {
      level = source.level;
    }
  }
  return { role: standing.role, level, sources };
}

export async function resolveCaller(
  env: PrivateEnv,
  row: RelicRow,
  request: Request,
  input: {
    readonly publishToken?: unknown;
    /** The signed-in address, when there is a session. */
    readonly email: string | undefined;
  }
): Promise<Caller> {
  if (row.expiresAt !== undefined && row.expiresAt <= env.now) {
    throw new ProblemError('relic_expired', { relic_id: row.id });
  }
  const facts: Fact[] = [];
  let editing = false;
  let linkRefusal: ProblemError | undefined;
  let proven: LinkRow | undefined;
  if (
    typeof input.publishToken === 'string' &&
    (await publishTokenOk(row, input.publishToken))
  ) {
    facts.push({ level: 'edit', versions: 'all', via: 'publish_token' });
  } else {
    try {
      proven = await provenLink(env, row, request);
      if (proven !== undefined) {
        facts.push({
          level: linkLevel(proven),
          versions: await linkVersions(env, row, proven),
          via: 'link',
        });
      }
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      linkRefusal = error;
    }
    if (input.email !== undefined) {
      const me = await currentIdentity(env, input.email);
      if (me !== undefined) {
        const owner = await ownerRecord(env, row);
        editing = sharingAllowed(env.config, owner.email);
        const { sources } = await identityStanding(env, row, owner, me);
        // A person who joined an edit link edits as themselves, on the
        // versions the link opens, while the link is live and at edit.
        const joined = proven;
        if (
          joined !== undefined &&
          linkLevel(joined) === 'edit' &&
          joined.members.some((m) => m.identityId === me.identityId) &&
          (await editorRestore(env, row, me.identityId)) !== undefined
        ) {
          facts.push({
            level: 'edit',
            versions: await linkVersions(env, row, joined),
            via: 'identity',
          });
        }
        if (sources.length > 0) {
          const readable = await readableVersions(
            env,
            row,
            me.kemKeyId,
            me,
            owner
          );
          for (const source of sources) {
            facts.push({
              level: source.level,
              versions: readable.filter(source.covers),
              via: 'identity',
            });
          }
        }
      }
    }
  }

  /** The refusal for a caller none of whose facts grant what was asked. */
  const refusal = (): ProblemError => {
    if (linkRefusal !== undefined) return linkRefusal;
    if (input.email === undefined && facts.length === 0) {
      return new ProblemError('sign_in_required');
    }
    return new ProblemError('private_access_denied', { relic_id: row.id });
  };
  const tooLow = (need: Level): ProblemError =>
    linkRefusal ??
    new ProblemError('level_required', { relic_id: row.id, needs: need });
  const enough = (need: Level) =>
    facts.filter((fact) => LEVEL_RANK[fact.level] >= LEVEL_RANK[need]);

  return {
    facts,
    editing,
    atLeast: (need) => enough(need).length > 0,
    reach(need) {
      const qualifying = enough(need);
      if (qualifying.length === 0) {
        throw facts.length === 0 ? refusal() : tooLow(need);
      }
      if (qualifying.some((fact) => fact.versions === 'all')) return 'all';
      return [
        ...new Set(qualifying.flatMap((fact) => fact.versions as number[])),
      ];
    },
    require(need, version) {
      const covering = facts.filter(
        (fact) => fact.versions === 'all' || fact.versions.includes(version)
      );
      if (covering.some((fact) => LEVEL_RANK[fact.level] >= LEVEL_RANK[need])) {
        return;
      }
      throw covering.length > 0 ? tooLow(need) : refusal();
    },
  };
}
