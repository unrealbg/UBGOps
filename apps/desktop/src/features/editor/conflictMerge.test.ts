import { describe, expect, it } from 'vitest';
import {
  MAX_MYERS_EDIT_DISTANCE,
  MAX_THREE_WAY_COMBINED_BYTES,
  MAX_THREE_WAY_MERGE_LINES,
  composeConflictResolution,
  computeThreeWayMerge,
  tokenizeLinesLf,
} from './conflictMerge';

const LF = { newline: 'lf' as const, bom: false };
const CRLF_BOM = { newline: 'crLf' as const, bom: true };

describe('02B.3C Bounded Three-Way Merge Engine', () => {
  it('1: handles local-only, remote-only, and identical unchanged cases cleanly', () => {
    const base = 'alpha=1\nbeta=2\n';

    const localOnly = computeThreeWayMerge({
      baseText: base,
      localText: 'alpha=10\nbeta=2\n',
      remoteText: base,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(localOnly.conflicts).toHaveLength(0);
    expect(
      composeConflictResolution(localOnly, {}, base).resolvedText,
    ).toBe('alpha=10\nbeta=2\n');

    const remoteOnly = computeThreeWayMerge({
      baseText: base,
      localText: base,
      remoteText: 'alpha=1\nbeta=20\n',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(remoteOnly.conflicts).toHaveLength(0);
    expect(
      composeConflictResolution(remoteOnly, {}, 'alpha=1\nbeta=20\n').resolvedText,
    ).toBe('alpha=1\nbeta=20\n');
  });

  it('2: auto-composes non-overlapping insertions, deletions, and replacements', () => {
    const base = [
      'section=head',
      'line2=keep',
      'line3=delete_me',
      'line4=middle',
      'line5=replace_remote',
      'line6=tail',
      '',
    ].join('\n');

    const local = [
      'section=head',
      'local_inserted=yes',
      'line2=keep',
      'line4=middle',
      'line5=replace_remote',
      'line6=tail',
      '',
    ].join('\n');

    const remote = [
      'section=head',
      'line2=keep',
      'line3=delete_me',
      'line4=middle',
      'line5=REMOTE_VALUE',
      'line6=tail',
      'remote_appended=yes',
      '',
    ].join('\n');

    const result = computeThreeWayMerge({
      baseText: base,
      localText: local,
      remoteText: remote,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(result.conflicts).toHaveLength(0);
    expect(result.fallbackToManual).toBe(false);
    expect(result.autoResolvedCount).toBeGreaterThanOrEqual(3);

    const composed = composeConflictResolution(result, {}, remote);
    expect(composed.unresolvedCount).toBe(0);
    expect(composed.canApply).toBe(true);
    expect(composed.resolvedText).toBe(
      [
        'section=head',
        'local_inserted=yes',
        'line2=keep',
        'line4=middle',
        'line5=REMOTE_VALUE',
        'line6=tail',
        'remote_appended=yes',
        '',
      ].join('\n'),
    );
  });

  it('3: auto-resolves identical concurrent edits across single and partial spans', () => {
    const base = 'a=1\nb=2\nc=3\n';
    const bothChangedLine2 = computeThreeWayMerge({
      baseText: base,
      localText: 'a=1\nb=SHARED\nc=3\n',
      remoteText: 'a=1\nb=SHARED\nc=3\n',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(bothChangedLine2.conflicts).toHaveLength(0);
    expect(bothChangedLine2.identicalConcurrentCount).toBe(1);
    expect(
      composeConflictResolution(bothChangedLine2, {}, 'a=1\nb=SHARED\nc=3\n').resolvedText,
    ).toBe('a=1\nb=SHARED\nc=3\n');

    const identicalPlusDisjoint = computeThreeWayMerge({
      baseText: 'k1=1\nk2=2\nk3=3\n',
      localText: 'k1=SAME\nk2=2\nk3=LOCAL\n',
      remoteText: 'k1=SAME\nk2=REMOTE\nk3=3\n',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(identicalPlusDisjoint.conflicts).toHaveLength(0);
    expect(identicalPlusDisjoint.identicalConcurrentCount).toBe(1);
    expect(
      composeConflictResolution(identicalPlusDisjoint, {}, 'k1=SAME\nk2=REMOTE\nk3=3\n').resolvedText,
    ).toBe('k1=SAME\nk2=REMOTE\nk3=LOCAL\n');
  });

  it('4-5: reports overlapping replacements, delete-vs-edit, and competing insertions explicitly without marker injection', () => {
    const overlap = computeThreeWayMerge({
      baseText: 'hdr\nport=8080\nmode=safe\nftr\n',
      localText: 'hdr\nport=9090\nmode=safe\nftr\n',
      remoteText: 'hdr\nmode=safe\nftr\n', // deleted port line vs local edited port
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(overlap.conflicts).toHaveLength(1);
    expect(overlap.conflicts[0]!.localText).toBe('port=9090\n');
    expect(overlap.conflicts[0]!.remoteText).toBe('');

    const competingInsert = computeThreeWayMerge({
      baseText: 'top\nbot\n',
      localText: 'top\nlocal_opt=1\nbot\n',
      remoteText: 'top\nremote_opt=2\nbot\n',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(competingInsert.conflicts).toHaveLength(1);
    const unresolved = composeConflictResolution(competingInsert, {}, 'top\nremote_opt=2\nbot\n');
    expect(unresolved.unresolvedCount).toBe(1);
    expect(unresolved.canApply).toBe(false);
    expect(unresolved.resolvedText).toBeNull();

    const chosenLocal = composeConflictResolution(
      competingInsert,
      { 'conflict-1': 'local' },
      'top\nremote_opt=2\nbot\n',
    );
    expect(chosenLocal.canApply).toBe(true);
    expect(chosenLocal.resolvedText).toBe('top\nlocal_opt=1\nbot\n');
    expect(chosenLocal.resolvedText).not.toContain('<<<<<<<');

    const chosenBoth = composeConflictResolution(
      competingInsert,
      { 'conflict-1': 'bothRemoteFirst' },
      'top\nremote_opt=2\nbot\n',
    );
    expect(chosenBoth.resolvedText).toBe('top\nremote_opt=2\nlocal_opt=1\nbot\n');
  });

  it('6: catches repeated-line and missing-newline insertion boundaries safely', () => {
    const repeatedBase = 'dup\ndup\nend\n';
    const localInsert = 'dup\nLOCAL_MID\ndup\nend\n';
    const remoteDelete = 'dup\nend\n';

    const repeatedConflict = computeThreeWayMerge({
      baseText: repeatedBase,
      localText: localInsert,
      remoteText: remoteDelete,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(repeatedConflict.conflicts.length).toBeGreaterThanOrEqual(1);

    // Adjacent newline removal + insertion on EOF must conflict rather than fuse two lines together.
    const fuseHazard = computeThreeWayMerge({
      baseText: 'a\nb\n',
      localText: 'a\nb', // removed trailing newline
      remoteText: 'a\nb\nc\n', // appended line after b\n
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(fuseHazard.conflicts).toHaveLength(1);
    expect(fuseHazard.conflicts[0]!.localText).toBe('b');
    expect(fuseHazard.conflicts[0]!.remoteText).toBe('b\nc\n');

    // Adjacent repeated-line delete-vs-edit ambiguity must conflict rather than auto-merge silently.
    const repeatedDeleteVsEdit = computeThreeWayMerge({
      baseText: 'dup\ndup\ndup\n',
      localText: 'dup\ndup\n',
      remoteText: 'dup\nmod\ndup\n',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(repeatedDeleteVsEdit.conflicts.length).toBeGreaterThanOrEqual(1);
  });

  it('7: falls back deterministically when complexity, line, or byte bounds are exceeded', () => {
    const lineOverflow = computeThreeWayMerge({
      baseText: `${'x\n'.repeat(MAX_THREE_WAY_MERGE_LINES + 5)}a\n`,
      localText: `${'x\n'.repeat(MAX_THREE_WAY_MERGE_LINES + 5)}local\n`,
      remoteText: `${'x\n'.repeat(MAX_THREE_WAY_MERGE_LINES + 5)}remote\n`,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(lineOverflow.fallbackToManual).toBe(true);
    expect(lineOverflow.fallbackReason).toBe('lineBoundExceeded');
    expect(lineOverflow.conflicts).toHaveLength(1);

    const bigChunk = 'u'.repeat(Math.floor(MAX_THREE_WAY_COMBINED_BYTES / 3) + 128);
    const byteOverflow = computeThreeWayMerge({
      baseText: `${bigChunk}\nbase`,
      localText: `${bigChunk}\nlocal`,
      remoteText: `${bigChunk}\nremote`,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(byteOverflow.fallbackToManual).toBe(true);
    expect(byteOverflow.fallbackReason).toBe('byteBoundExceeded');
    expect(byteOverflow.conflicts).toHaveLength(1);

    // Unique-free repeated blocks forcing > MAX_MYERS_EDIT_DISTANCE edit distance.
    const dCount = MAX_MYERS_EDIT_DISTANCE + 40;
    const myersBase = Array.from({ length: dCount }, (_, i) => `k${i % 3}\n`).join('');
    const myersLocal = Array.from({ length: dCount }, (_, i) => `l${i % 3}\n`).join('');
    const myersRemote = Array.from({ length: dCount }, (_, i) => `r${i % 3}\n`).join('');
    const complexityFallback = computeThreeWayMerge({
      baseText: myersBase,
      localText: myersLocal,
      remoteText: myersRemote,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(complexityFallback.fallbackToManual).toBe(true);
    expect(complexityFallback.fallbackReason).toBe('complexityBoundExceeded');
  });

  it('8: preserves empty files, missing EOF newline, CRLF/BOM metadata differences, and payload caps', () => {
    const emptyMerge = computeThreeWayMerge({
      baseText: '',
      localText: 'local_first',
      remoteText: '',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(emptyMerge.conflicts).toHaveLength(0);
    expect(composeConflictResolution(emptyMerge, {}, '').resolvedText).toBe('local_first');

    const resolveToEmpty = computeThreeWayMerge({
      baseText: 'old=1\n',
      localText: 'local=2\n',
      remoteText: '',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(resolveToEmpty.conflicts).toHaveLength(1);
    const composedEmpty = composeConflictResolution(resolveToEmpty, { 'conflict-1': 'remote' }, '');
    expect(composedEmpty.unresolvedCount).toBe(0);
    expect(composedEmpty.resolvedText).toBe('');
    expect(composedEmpty.canApply).toBe(true);

    const eofMissingBase = 'first\nsecond';
    const metaDiff = computeThreeWayMerge({
      baseText: eofMissingBase,
      localText: 'LOCAL_FIRST\nsecond',
      remoteText: 'first\nsecond\nREMOTE_THIRD',
      baseEncoding: CRLF_BOM,
      localEncoding: CRLF_BOM,
      remoteEncoding: LF,
    });
    expect(metaDiff.conflicts).toHaveLength(0);
    expect(metaDiff.encodingDiff.differs).toBe(true);
    expect(metaDiff.encodingDiff.newlineDiffers).toBe(true);
    expect(metaDiff.encodingDiff.bomDiffers).toBe(true);
    expect(metaDiff.encodingDiff.targetNewline).toBe('lf');
    expect(metaDiff.encodingDiff.targetBom).toBe(false);

    const composed = composeConflictResolution(
      metaDiff,
      {},
      'first\nsecond\nREMOTE_THIRD',
    );
    expect(composed.resolvedText).toBe('LOCAL_FIRST\nsecond\nREMOTE_THIRD');
    expect(tokenizeLinesLf(composed.resolvedText!).join('')).toBe(composed.resolvedText);
  });

  it('9: handles non-ASCII UTF-8 and max-size sparse edits fast and deterministically', () => {
    const unicodeBase = 'ключ=база\nпорядок=данные\n🚀=status\n日本語=テスト\n';
    const unicodeRes = computeThreeWayMerge({
      baseText: unicodeBase,
      localText: 'ключ=локальный\nпорядок=данные\n🚀=status\n日本語=テスト\n',
      remoteText: 'ключ=база\nпорядок=данные\n🚀=remote\n日本語=テスト\n',
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(unicodeRes.conflicts).toHaveLength(0);
    expect(
      composeConflictResolution(unicodeRes, {}, 'ключ=база\nпорядок=данные\n🚀=remote\n日本語=テスト\n')
        .resolvedText,
    ).toBe('ключ=локальный\nпорядок=данные\n🚀=remote\n日本語=テスト\n');

    // Sparse edits on ~1.4 MiB documents stay well under 25k lines and finish cleanly.
    const filler = Array.from({ length: 14_000 }, (_, i) => `row_${i}=${'x'.repeat(85)}\n`).join('');
    const bigBase = `head=0\n${filler}tail=0\n`;
    const bigLocal = `head=LOCAL\n${filler}tail=0\n`;
    const bigRemote = `head=0\n${filler}tail=REMOTE\n`;
    const bigMerge = computeThreeWayMerge({
      baseText: bigBase,
      localText: bigLocal,
      remoteText: bigRemote,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(bigMerge.fallbackToManual).toBe(false);
    expect(bigMerge.conflicts).toHaveLength(0);
    const bigComposed = composeConflictResolution(bigMerge, {}, bigRemote);
    expect(bigComposed.resolvedText).toBe(`head=LOCAL\n${filler}tail=REMOTE\n`);
    expect(bigComposed.validation?.canHoldLocally).toBe(true);
    expect(bigComposed.validation?.canSave).toBe(false);
  });

  it('10: flags ambiguous sliding deletion vs remote edit over repeated lines (Task 7)', () => {
    const base = 'a\nx\nx\nx\nb\n';
    const localDelOneX = 'a\nx\nx\nb\n';
    const remoteEditFirstX = 'a\nM\nx\nx\nb\n';
    const remoteEditLastX = 'a\nx\nx\nM\nb\n';

    const fwdFirst = computeThreeWayMerge({
      baseText: base,
      localText: localDelOneX,
      remoteText: remoteEditFirstX,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(fwdFirst.conflicts.length).toBeGreaterThan(0);

    const revFirst = computeThreeWayMerge({
      baseText: base,
      localText: remoteEditFirstX,
      remoteText: localDelOneX,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(revFirst.conflicts.length).toBeGreaterThan(0);

    const fwdLast = computeThreeWayMerge({
      baseText: base,
      localText: localDelOneX,
      remoteText: remoteEditLastX,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(fwdLast.conflicts.length).toBeGreaterThan(0);

    const revLast = computeThreeWayMerge({
      baseText: base,
      localText: remoteEditLastX,
      remoteText: localDelOneX,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(revLast.conflicts.length).toBeGreaterThan(0);
  });

  it('11: flags ambiguous insertion inside repeated-line run vs deletion', () => {
    const base = 'x\nx\nx\n';
    const localInsert = 'x\nINS\nx\nx\n';
    const remoteDelete = 'x\nx\n';

    const fwd = computeThreeWayMerge({
      baseText: base,
      localText: localInsert,
      remoteText: remoteDelete,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(fwd.conflicts.length).toBeGreaterThan(0);

    const rev = computeThreeWayMerge({
      baseText: base,
      localText: remoteDelete,
      remoteText: localInsert,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(rev.conflicts.length).toBeGreaterThan(0);
  });

  it('12: handles uniform-token insertion vs edit and identical concurrent repeated insertion', () => {
    const base = 'a\nx\nx\nb\n';
    const localInsertX = 'a\nx\nx\nx\nb\n';
    const remoteEditX = 'a\nM\nx\nb\n';

    const vsEdit = computeThreeWayMerge({
      baseText: base,
      localText: localInsertX,
      remoteText: remoteEditX,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(vsEdit.conflicts.length).toBeGreaterThan(0);

    const vsIdentical = computeThreeWayMerge({
      baseText: base,
      localText: localInsertX,
      remoteText: localInsertX,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(vsIdentical.conflicts).toHaveLength(0);
    expect(vsIdentical.identicalConcurrentCount).toBeGreaterThanOrEqual(1);
    expect(composeConflictResolution(vsIdentical, {}, localInsertX).resolvedText).toBe(localInsertX);
  });

  it('13: preserves clean auto-compose for repeated-line blocks separated by unique anchor', () => {
    const base = 'a\nx\nx\nunique\nx\nx\nb\n';
    const localTopDel = 'a\nx\nunique\nx\nx\nb\n';
    const remoteBottomEdit = 'a\nx\nx\nunique\nM\nx\nb\n';

    const fwd = computeThreeWayMerge({
      baseText: base,
      localText: localTopDel,
      remoteText: remoteBottomEdit,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(fwd.conflicts).toHaveLength(0);
    expect(composeConflictResolution(fwd, {}, remoteBottomEdit).resolvedText).toBe(
      'a\nx\nunique\nM\nx\nb\n',
    );

    const rev = computeThreeWayMerge({
      baseText: base,
      localText: remoteBottomEdit,
      remoteText: localTopDel,
      baseEncoding: LF,
      localEncoding: LF,
      remoteEncoding: LF,
    });
    expect(rev.conflicts).toHaveLength(0);
    expect(composeConflictResolution(rev, {}, localTopDel).resolvedText).toBe(
      'a\nx\nunique\nM\nx\nb\n',
    );
  });
});
