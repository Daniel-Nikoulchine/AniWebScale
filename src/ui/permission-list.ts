import { log } from '../utils/logger';
export interface PermissionListEntry {
  id: string;
  state: string;
  stateClass: string;
}

interface PermissionListOptions {
  container: HTMLElement;
  clearButton: HTMLButtonElement;
  entries: readonly PermissionListEntry[];
  emptyMessage: string;
  removeLabel: string;
  onRemove: (entry: PermissionListEntry) => void | Promise<void>;
  onClear: (entries: readonly PermissionListEntry[]) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

function runListAction(action: () => void | Promise<void>, onError?: (error: unknown) => void): void {
  void (async () => {
    try {
      await action();
    } catch (error) {
      if (onError) onError(error);
      else log.error('[AniWebScale] Permission list action failed:', error);
    }
  })();
}

export function renderPermissionList(options: PermissionListOptions): void {
  const { container, clearButton, entries } = options;
  container.replaceChildren();
  clearButton.disabled = entries.length === 0;
  clearButton.onclick = () => runListAction(() => options.onClear(entries), options.onError);

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = options.emptyMessage;
    container.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'site-row';

    const text = document.createElement('code');
    text.textContent = entry.id;

    const state = document.createElement('span');
    state.className = `permission ${entry.stateClass}`;
    state.textContent = entry.state;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = options.removeLabel;
    remove.addEventListener('click', () => runListAction(() => options.onRemove(entry), options.onError));

    row.append(text, state, remove);
    container.appendChild(row);
  }
}
