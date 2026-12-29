/**
 * The unfurl card's copy, and the only place it is written.
 *
 * What the card carries: the relic's coarse renderer class, and the
 * publisher-declared title when there is one. The publishing client defaults
 * that title to the source filename, so the card can name a file, and a
 * publisher who declines a title removes it. The class is not declinable,
 * because it is derived from the bytes rather than chosen.
 *
 * What it never carries: the contents, the envelope header's authoritative
 * filename and declared mimetype, which stay inside the AEAD, and anything
 * finer than the renderer class.
 * Why the class is allowed here at all. It is the coarse category the frame
 * already concedes to the operator on the grant, so the card is a new
 * audience for a field the service has always held rather than a new field.
 * What the recipient gets for it is the thing the card exists to give them:
 * on an unfamiliar domain, knowing a link holds an archive or an HTML page
 * is the difference between a decision and a guess. The cost, and the
 * boundary that replaces the class's former absence from this origin, is
 * recorded in `spec/format.md` 3.6.
 *
 * How the closing sentence is chosen. The tail describes what the viewer
 * actually does when a recipient opens the link: content on the page, a
 * player in the browser, or a file downloaded to the device. The authority
 * for that description is CLASS_BEHAVIOUR from @relic/format, not
 * isRenderable. A previous revision chose the tail using isRenderable, which
 * represents telemetry vocabulary for the success metric rather than viewer
 * behavior. Because media sits outside RENDERABLE_CLASSES, that choice made
 * the card falsely claim that audio and video relics download to your
 * device when the viewer actually plays them in your browser. Keying on
 * CLASS_BEHAVIOUR ensures the card tells the truth about viewer behavior.
 */

import {
  CLASS_BEHAVIOUR,
  type ClassBehaviour,
  type RendererClass,
} from '@relic/format';
import type { CoverKind } from '@relic/format/cover';
export const CLASS_PHRASES: Record<RendererClass, string> = {
  markdown: 'A Markdown document.',
  code: 'A source code file.',
  html: 'An HTML page.',
  jsx: 'A JSX component.',
  image: 'An image.',
  pdf: 'A PDF document.',
  model: 'A 3D model.',
  media: 'An audio or video file.',
  archive: 'An archive.',
  binary: 'A binary file.',
  otio: 'An OpenTimelineIO timeline.',
  notebook: 'A Jupyter notebook.',
  document: 'A document.',
  spreadsheet: 'A spreadsheet.',
  folder: 'A folder of files.',
};

export const CLASS_TITLES: Record<RendererClass, string> = {
  markdown: 'A Markdown relik',
  code: 'A code relik',
  html: 'An HTML relik',
  jsx: 'A JSX relik',
  image: 'An image relik',
  pdf: 'A PDF relik',
  model: 'A 3D model relik',
  media: 'A media relik',
  archive: 'An archive relik',
  notebook: 'A notebook relik',
  document: 'A document relik',
  spreadsheet: 'A spreadsheet relik',
  binary: 'A binary relik',
  otio: 'An OpenTimelineIO relik',
  folder: 'A folder relik',
};

export const BEHAVIOUR_TAILS: Record<ClassBehaviour, string> = {
  renders:
    'It opens in your browser, and only someone holding the whole link, including the part after the #, can read it.',
  plays:
    'It plays in your browser, and only someone holding the whole link, including the part after the #, can open it.',
  downloads:
    'It downloads to your device, and only someone holding the whole link, including the part after the #, can open it.',
};
export const FALLBACK_TITLE = 'A relik';

export const CARD_DESCRIPTION =
  'An encrypted file. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it.';

export interface CardCopy {
  readonly title: string;
  readonly description: string;
}

/**
 * Return the card title and description for a relic.
 *
 * When the renderer class is undefined (the relic is unknown, expired,
 * tombstoned, or failed to load), the copy falls back to the constant
 * encrypted-file card.
 */
export function cardCopy(rendererClass: RendererClass | undefined): CardCopy {
  if (rendererClass === undefined) {
    return {
      title: FALLBACK_TITLE,
      description: CARD_DESCRIPTION,
    };
  }

  const phrase = CLASS_PHRASES[rendererClass];
  const tail = BEHAVIOUR_TAILS[CLASS_BEHAVIOUR[rendererClass]];
  return {
    title: CLASS_TITLES[rendererClass],
    description: `${phrase} ${tail}`,
  };
}

/**
 * The card a private relic gets, whatever its class. The renderer class
 * describes the content, and a private relic's content and title are not
 * something this service may describe (plan 4.13).
 */
export const PRIVATE_CARD: CardCopy = {
  title: 'Relik',
  description: 'A private relik. Sign in to open it.',
};

/**
 * The card a public copy gets. The other tails say only someone holding the
 * part after `#` can read the file, which is false of a copy.
 */
export const PUBLIC_COPY_CARD: CardCopy = {
  title: 'A public relik',
  description: 'A public relik. Anyone with this link can open it.',
};

export const COVER_ALT: Readonly<Record<CoverKind, string>> = {
  markdown: 'The opening of this Markdown document, as it renders.',
  code: 'The first lines of this code file, as they render.',
  html: 'The top of this HTML page, as it renders.',
  jsx: 'The top of this JSX component, as it renders.',
  image: 'This image, cropped to the card.',
  pdf: "The top of this PDF's first page.",
  video: 'A frame from the opening seconds of this video.',
  'audio-artwork': 'The artwork embedded in this audio file.',
  'audio-waveform': 'The waveform of this audio file.',
  archive: 'The list of files inside this archive.',
};
