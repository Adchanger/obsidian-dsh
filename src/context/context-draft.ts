import type { ActiveNoteContext, ReferenceNote, SelectionRange } from './context-builder';

export interface SelectedNoteContext extends SelectionRange {
  path: string;
  title: string;
}

/** Immutable inputs captured before any asynchronous session startup or file reads. */
export interface ContextSnapshot {
  notePath?: string;
  activeNote?: ActiveNoteContext;
  references: ReferenceNote[];
  selection?: SelectedNoteContext;
}

export function selectionKey(note: ActiveNoteContext | undefined): string | undefined {
  const selection = note?.selection;
  return selection?.text.trim()
    ? JSON.stringify([note!.path, selection.fromLine, selection.toLine,
      selection.fromCh, selection.toCh, selection.text])
    : undefined;
}

/** Per-composer choices. Editor updates never silently re-add removed context. */
export class ContextDraft {
  private excluded = new Set<string>();
  private attached = new Map<string, ReferenceNote>();
  private dismissedSelection?: string;
  private lastSelection?: string;

  sync(active: ActiveNoteContext | undefined): void {
    const key = selectionKey(active);
    if (key !== this.lastSelection) this.dismissedSelection = undefined;
    this.lastSelection = key;
  }

  add(note: ReferenceNote): void {
    this.excluded.delete(note.path);
    this.attached.set(note.path, { ...note });
  }

  remove(path: string): void {
    this.attached.delete(path);
    this.excluded.add(path);
  }

  dismissSelection(active: ActiveNoteContext | undefined): void {
    this.dismissedSelection = selectionKey(active);
  }

  /** Consume only this turn's references; later composer edits belong to the next turn. */
  consume(snapshot: ContextSnapshot): void {
    for (const note of [...(snapshot.activeNote ? [snapshot.activeNote] : []), ...snapshot.references]) {
      this.remove(note.path);
    }
    if (snapshot.selection) {
      this.dismissedSelection = selectionKey({
        path: snapshot.selection.path, title: snapshot.selection.title, content: '', selection: snapshot.selection,
      });
    }
  }

  rename(oldPath: string, note: ReferenceNote): void {
    if (this.attached.delete(oldPath)) this.attached.set(note.path, { ...note });
    if (this.excluded.delete(oldPath)) this.excluded.add(note.path);
  }

  reset(): void {
    this.excluded.clear();
    this.attached.clear();
    this.dismissedSelection = undefined;
  }

  snapshot(active: ActiveNoteContext | undefined, autoInclude: boolean): ContextSnapshot {
    this.sync(active);
    const include = active && !this.excluded.has(active.path)
      && (autoInclude || this.attached.has(active.path));
    const activeNote = include ? { ...active, selection: undefined } : undefined;
    const key = selectionKey(active);
    return {
      notePath: active?.path,
      activeNote,
      references: [...this.attached.values()]
        .filter(note => note.path !== activeNote?.path).map(note => ({ ...note })),
      selection: key && key !== this.dismissedSelection && active?.selection
        ? { ...active.selection, path: active.path, title: active.title } : undefined,
    };
  }
}
