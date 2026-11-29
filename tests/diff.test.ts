import { describe, expect, it } from 'vitest';
import { diffFromArguments, diffSummary, lineDiff } from '../src/ui/diff';

const kinds = (lines: ReturnType<typeof lineDiff>) => lines.map(line => `${line.kind}:${line.text}`);

describe('line diff', () => {
  it('keeps shared lines and marks only the changed ones', () => {
    const lines = lineDiff('# Title\nold body\nfooter', '# Title\nnew body\nfooter');
    expect(kinds(lines)).toEqual(['same:# Title', 'del:old body', 'add:new body', 'same:footer']);
    expect(diffSummary(lines)).toEqual({ added: 1, removed: 1 });
  });

  it('treats a new file as pure additions and a deletion as pure removals', () => {
    expect(kinds(lineDiff('', 'a\nb'))).toEqual(['del:', 'add:a', 'add:b']);
    expect(diffSummary(lineDiff('a\nb', ''))).toEqual({ added: 1, removed: 2 });
  });

  it('does not diff identical content', () => {
    expect(diffSummary(lineDiff('same\ntext', 'same\ntext'))).toEqual({ added: 0, removed: 0 });
  });

  it('degrades to replacement for very large rewrites instead of hanging', () => {
    const before = Array.from({ length: 600 }, (_, i) => `line ${i}`).join('\n');
    const after = Array.from({ length: 600 }, (_, i) => `other ${i}`).join('\n');
    const summary = diffSummary(lineDiff(before, after));
    expect(summary).toEqual({ added: 600, removed: 600 });
  });
});

describe('recovering changes from tool arguments', () => {
  it('reads old_string/new_string pairs', () => {
    const parsed = diffFromArguments(JSON.stringify({ path: 'a.md', old_string: 'before', new_string: 'after' }));
    expect(parsed).toEqual({ oldText: 'before', newText: 'after' });
  });

  it('treats a write with content only as an addition', () => {
    const parsed = diffFromArguments(JSON.stringify({ path: 'a.md', content: '# New' }));
    expect(parsed).toEqual({ oldText: '', newText: '# New' });
  });

  it('ignores non-JSON arguments and payloads without document text', () => {
    expect(diffFromArguments('/vault/note.md')).toBeNull();
    expect(diffFromArguments(JSON.stringify({ command: 'ls' }))).toBeNull();
    expect(diffFromArguments(undefined)).toBeNull();
  });
});
