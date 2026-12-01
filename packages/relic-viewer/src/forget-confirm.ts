/**
 * Forget on the dashboard drops this browser's saved key for a relik. The relik
 * stays on the service, but nothing in this browser can open it again: only the
 * original link or a key backup can. That can't be taken back from here, so
 * the button asks twice: once to be sure it was meant, and once to say what is
 * lost. Cancel is on both steps, and nothing is forgotten until the second yes.
 */

export interface ForgetControl {
  /** The Forget button, which swaps itself for the two questions. */
  readonly element: HTMLElement;
}

function button(
  className: string,
  label: string,
  onClick: () => void
): HTMLButtonElement {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = className;
  control.textContent = label;
  control.addEventListener('click', onClick);
  return control;
}

function line(className: string, text: string): HTMLElement {
  const note = document.createElement('p');
  note.className = className;
  note.setAttribute('role', 'alert');
  note.textContent = text;
  return note;
}

export function createForgetControl(input: {
  readonly title: string;
  /** Runs once, after the second confirmation. */
  readonly onForget: () => void;
}): ForgetControl {
  const element = document.createElement('div');
  element.className = 'forget-control';

  const show = (...children: HTMLElement[]): void => {
    element.replaceChildren(...children);
  };

  const idle = (): void => {
    show(button('action action-forget', 'Forget', first));
  };

  function first(): void {
    show(
      line(
        'forget-question',
        `Forget the saved key for \u201c${input.title}\u201d on this browser?`
      ),
      button('action forget-continue', 'Continue', second),
      button('action forget-cancel', 'Cancel', idle)
    );
  }

  function second(): void {
    show(
      line(
        'forget-question',
        'Last check. This browser will no longer be able to open this relik. Only the original link or a key backup can, and Relik can\u2019t recover a key for you.'
      ),
      button('action danger forget-confirm', 'Forget the key', () =>
        input.onForget()
      ),
      button('action forget-cancel', 'Keep it', idle)
    );
  }

  idle();
  return { element };
}
