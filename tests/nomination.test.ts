import { describe, test } from 'vitest';
import {
  applyFreeBallNomination,
  currentFreeBallNominee,
  freeBallCandidates,
  freeBallNotice,
  isFreeBallCandidate,
} from '../src/core/nomination';
import { isOn, newFrame } from '../src/core/rules';
import type { Frame } from '../src/core/rules';
import type { BallPosition } from '../src/core/rules';
import { initialLayout } from '../src/core/table';

function ok(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) throw new Error(`${msg ? msg + '：' : ''}期望 ${expected}，实际 ${actual}`);
}

const tablePositions = (): BallPosition[] => initialLayout().map(b => ({ id: b.id, x: b.x, z: b.z, onTable: b.onTable !== false }));

function freeFrame(extra: Partial<Frame> = {}): Frame {
  return { ...newFrame({ redsLeft: 3 }), freeBall: true, ...extra };
}

describe('T13 · 自由球申报候选', () => {
  test('非自由球 / 已局终：没有候选，任何球都不可申报', () => {
    const f = newFrame();
    eq(freeBallCandidates(f, tablePositions()).length, 0, '非自由球无候选');
    ok(!isFreeBallCandidate(f, 'black', tablePositions()), '非自由球不可申报');
    const over: Frame = { ...freeFrame(), over: true };
    eq(freeBallCandidates(over, tablePositions()).length, 0, '局终无候选');
  });

  test('红球阶段：六颗彩球按 黄→绿→棕→蓝→粉→黑 顺序都可申报；红球与母球不可申报', () => {
    const f = freeFrame();
    const cands = freeBallCandidates(f, tablePositions());
    eq(cands.map(c => c.id).join(','), 'yellow,green,brown,blue,pink,black', '候选顺序');
    eq(cands[5].label, '黑球', '显示名');
    ok(!isFreeBallCandidate(f, 'red', tablePositions()), '红球不可申报');
    ok(!isFreeBallCandidate(f, 'red-0', tablePositions()), '红球 id 不可申报');
    ok(!isFreeBallCandidate(f, 'cue', tablePositions()), '母球不可申报');
    ok(!isFreeBallCandidate(f, 'nope', tablePositions()), '未知球不可申报');
  });

  test('清彩阶段：当前真正的 ball on 不可申报，其余在台彩球可选', () => {
    const f = freeFrame({ redsLeft: 0, phase: 'colours', ballOn: 'green', coloursOn: ['green', 'brown', 'blue', 'pink', 'black'] });
    const ids = freeBallCandidates(f, tablePositions()).map(c => c.id);
    ok(!ids.includes('green'), '不能指定 ball on 本身');
    eq(ids.join(','), 'yellow,brown,blue,pink,black', '其余彩球可选');
    ok(!isFreeBallCandidate(f, 'green', tablePositions()), 'isFreeBallCandidate 拒绝 ball on');
  });

  test('只列台面上的球：已进袋（onTable=false）的彩球不在候选里', () => {
    const f = freeFrame();
    const pos = tablePositions().map(b => (b.id === 'pink' ? { ...b, onTable: false } : b));
    eq(freeBallCandidates(f, pos).map(c => c.id).join(','), 'yellow,green,brown,blue,black', '粉球不在台面');
    ok(!isFreeBallCandidate(f, 'pink', pos), '不在台面不可申报');
    // 省略 layout：保守列出规则允许的彩球
    eq(freeBallCandidates(f).length, 6, '无 layout 时列全部 6 彩');
  });

  test('applyFreeBallNomination：写申报 / 传 null 取消 / 非法输入不写；isOn 随之变化', () => {
    const f = freeFrame();
    const f2 = applyFreeBallNomination(f, 'pink');
    eq(f2.freeBallNominee, 'pink', '已申报粉球');
    eq(f.freeBallNominee, null, '不修改入参');
    eq(currentFreeBallNominee(f2), 'pink', '读取当前申报');
    ok(isOn(f2, 'pink'), '粉球为 on');
    ok(isOn(f2, 'red-0'), '红球仍为 on');
    ok(!isOn(f2, 'black'), '未申报的彩球不是 on');

    const f3 = applyFreeBallNomination(f2, null);
    eq(f3.freeBallNominee, null, '不指定：取消申报');
    ok(isOn(f3, 'black') && isOn(f3, 'pink'), '不指定维持旧行为（任何球都算）');

    const fBad = applyFreeBallNomination(f, 'green');
    ok(fBad.freeBallNominee == null || fBad.freeBallNominee === 'green', '合法申报或保持未申报');
    const fRed = applyFreeBallNomination(f, 'red');
    eq(fRed.freeBallNominee ?? null, null, '红球申报不写入');
    const fCue = applyFreeBallNomination(f, 'cue');
    eq(fCue.freeBallNominee ?? null, null, '母球申报不写入');
  });

  test('freeBallNotice：未申报提示可指定；已申报显示「自由球：指定 粉球」', () => {
    const f = freeFrame();
    ok(freeBallNotice(f).startsWith('自由球：可指定'), '未申报文案');
    eq(freeBallNotice(applyFreeBallNomination(f, 'pink')), '自由球：指定 粉球', '已申报文案');
    eq(freeBallNotice(applyFreeBallNomination(f, null)), freeBallNotice(f), '取消后回到未申报文案');
  });
});
