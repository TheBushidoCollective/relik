import {
  bindFrameChannel,
  createFrameSlot,
  type FrameChannel,
} from '../src/frame-channel.ts';
import { createLinkConfirmBar } from '../src/link-confirm-bar.ts';
import {
  describeLinkRequest,
  LinkConfirmGate,
} from '../src/open-link-confirm.ts';

const placeholder = document.querySelector<HTMLIFrameElement>('iframe')!;
const frame = document.createElement('iframe');
frame.setAttribute('sandbox', 'allow-scripts');
const bar = createLinkConfirmBar(new LinkConfirmGate(), () => {});
document.body.prepend(bar.element);
const proof = window as unknown as Window & {
  results: unknown[];
  docxChannel?: FrameChannel;
};
frame.src = placeholder.dataset.src!;
const mount = createFrameSlot(frame);
const channel = bindFrameChannel({
  frame,
  role: 'docx',
  readyType: 'relic:sandbox-ready',
  onBound: () => proof.results.push({ type: 'relic:sandbox-ready' }),
});
placeholder.replaceWith(mount);
proof.docxChannel = channel;
channel.subscribe((data) => {
  proof.results.push(data);
  if (
    typeof data !== 'object' ||
    data === null ||
    !('type' in data) ||
    data.type !== 'relic:open-link' ||
    !('href' in data)
  )
    return;
  const destination = describeLinkRequest(data.href);
  if (destination) bar.request(destination);
});
document.documentElement.setAttribute('data-proof-host-ready', '');
