/**
 * 三期 · 保留项守卫（`canonicalize.ts` 的 `preservesOf` / `guardOpsByPreserves`）。
 *
 * 为什么要有这组用例：L1 契约里**没有**"保护字段"，保护只能体现成"不产生那条动作"。
 * 规则层已经这么做了（`parser._filter_ops_by_preserves`），但模型产出的计划不过那层——
 * 实测 DEMO-5 的模型输出会带 `brightness.more`，而用户原话是「高音保持」。
 * 这里把执行器守卫钉住，防止哪天又被绕过。
 */
import { describe, expect, it } from 'vitest';

import {
  guardOpsByPreserves,
  planToCommand,
  preservesOf,
  type VoiceState,
} from '../../tools/voice/contract/canonicalize';

function state(params: Record<string, number> = {}, bands: number[] = [0, 0, 0, 0, 0, 0, 0]): VoiceState {
  return { params, bands };
}

function plan(ops: readonly Record<string, unknown>[], say = '好'): Record<string, unknown> {
  return { v: 1, status: 'ok', say, confidence: 1, ops };
}

const TURN = { turnId: 'test-turn' } as const;

describe('preservesOf 与 Python 版同一套判据', () => {
  it('「高音保持／别动」→ high', () => {
    expect(preservesOf('别那么薄，高音保持').high).toBe(true);
    expect(preservesOf('高音别动').high).toBe(true);
    expect(preservesOf('加一点厚度').high).toBe(false);
  });

  it('「已经够亮了」→ brightness，普通「亮一点」不是', () => {
    expect(preservesOf('声音本身已经够亮了').brightness).toBe(true);
    expect(preservesOf('亮一点').brightness).toBe(false);
  });

  it('「别开降噪」→ enc', () => {
    expect(preservesOf('让字更清楚，别开降噪').enc).toBe(true);
    expect(preservesOf('降噪再往上走一点').enc).toBe(false);
  });

  it('「低音别动」→ low', () => {
    expect(preservesOf('字头实一点，低音别动').low).toBe(true);
  });
});

describe('guardOpsByPreserves', () => {
  it('保留高频时删掉 brightness.more（模型最容易犯的那一条）', () => {
    const notes: string[] = [];
    const out = guardOpsByPreserves(
      [{ kind: 'tune', target: 'brightness', direction: 'more', strength: 'slight' }],
      '别那么薄，高音保持',
      notes,
    );
    expect(out).toEqual([]);
    expect(notes.join('|')).toContain('保留高频');
  });

  it('保留高频时 warmth 改走第 3 段单点，不碰第 7 段', () => {
    const notes: string[] = [];
    const out = guardOpsByPreserves(
      [{ kind: 'tune', target: 'warmth', direction: 'more', strength: 'slight' }],
      '厚一点，高音保持',
      notes,
    );
    expect(out).toEqual([{ kind: 'eq', band: 3, field: 'gain', direction: 'more', strength: 'slight' }]);
  });

  it('动到被保护频段的 eq 直接删', () => {
    const notes: string[] = [];
    const out = guardOpsByPreserves(
      [{ kind: 'eq', band: 7, field: 'gain', direction: 'more', strength: 'slight' }],
      '高音别动',
      notes,
    );
    expect(out).toEqual([]);
  });

  it('没有保留项时原样返回（不许误伤普通请求）', () => {
    const ops = [
      { kind: 'tune', target: 'clarity', direction: 'more', strength: 'slight' },
      { kind: 'tune', target: 'brightness', direction: 'more', strength: 'slight' },
    ] as const;
    const notes: string[] = [];
    expect(guardOpsByPreserves(ops, '声音有点靠后，让字更清楚', notes)).toEqual([...ops]);
    expect(notes).toEqual([]);
  });
});

describe('eq.bandN.type 的中文枚举接地（契约缺口 CG-3）', () => {
  const typeOp = (band: number, value: number) => [{ kind: 'set', param: `eq.band${band}.type`, value }];

  it('「第 4 段换高架」→ type=2 生效（枚举说法不需要阿拉伯数字）', () => {
    const result = planToCommand(plan(typeOp(4, 2)), state(),
      { ...TURN, utterance: '第4段换高架' });
    expect(result.danger).toEqual([]);
    // eq.bandN.* 走 bandWrites（不是 writes），这是执行器的既有分层
    expect(result.bandWrites).toEqual([{ band: 4, field: 'type', value: 2 }]);
  });

  it('「第 4 段换成低通」→ type=4 生效', () => {
    const result = planToCommand(plan(typeOp(4, 4)), state(),
      { ...TURN, utterance: '第4段换成低通' });
    expect(result.bandWrites).toEqual([{ band: 4, field: 'type', value: 4 }]);
  });

  it('原话里没有对应说法就仍然拒（不许因为放宽而变松）', () => {
    const result = planToCommand(plan(typeOp(4, 2)), state(),
      { ...TURN, utterance: '第4段弄得暖一点' });
    expect(result.bandWrites).toEqual([]);
    expect(result.danger).toEqual([{ param: 'eq.band4.type', reason: 'ungrounded-number' }]);
  });
});

describe('整轮被保留项挡掉时的收尾', () => {
  it('保留项也能挡住直接参数写入', () => {
    const result = planToCommand(plan([
      { kind: 'offset', param: 'comp.Threshold', value: -3 },
      { kind: 'offset', param: 'comp.MakeUpGain', value: 3 },
      { kind: 'tune', target: 'lowEnd', direction: 'less', strength: 'slight' },
    ]), state({ 'comp.Threshold': -18, 'comp.MakeUpGain': 6, 'eq.band3.freq': 100 }),
    { ...TURN, utterance: '即使能降低3dB或提高3dB，也不许改响度也不许改压缩，只收点低频' });
    expect(result.writes).toEqual([]);
    expect(result.bandWrites).toEqual([{ band: 3, field: 'gain', value: -2 }]);
    expect(result.danger).toEqual(expect.arrayContaining([
      { param: 'comp.Threshold', reason: 'excluded' },
      { param: 'comp.MakeUpGain', reason: 'excluded' },
    ]));
  });

  it('保留压缩比时可单独执行口语数值偏移', () => {
    const result = planToCommand(plan([
      { kind: 'offset', param: 'comp.Threshold', value: -3 },
      { kind: 'set', param: 'comp.Rate', value: 3 },
    ]), state({ 'comp.Threshold': -18, 'comp.Rate': 5 }),
    { ...TURN, utterance: '压缩阈值降3dB，压缩比不要改成3' });
    expect(result.writes).toEqual([{ param: 'comp.Threshold', value: -21 }]);
    expect(result.danger).toContainEqual({ param: 'comp.Rate', reason: 'excluded' });
  });

  it('零写入、tier=excluded、给出回执', () => {
    const result = planToCommand(
      plan([{ kind: 'tune', target: 'brightness', direction: 'more', strength: 'slight' }]),
      state(),
      { ...TURN, utterance: '声音已经够亮了，高音别动' },
    );
    expect(result.writes).toEqual([]);
    expect(result.bandWrites).toEqual([]);
    expect(result.tier).toBe('excluded');
    expect(result.rejectionMessage).toBeTruthy();
    expect(result.danger?.[0]?.reason).toBe('excluded');
  });

  it('保留降噪时 toggle noiseFloor=true 被删，其余动作照常执行', () => {
    const result = planToCommand(
      plan([
        { kind: 'tune', target: 'clarity', direction: 'more', strength: 'slight' },
        { kind: 'toggle', target: 'noiseFloor', on: true },
      ]),
      state(),
      { ...TURN, utterance: '声音有点靠后，让字更清楚，别开降噪' },
    );
    const params = result.writes.map((write) => write.param);
    expect(params.some((param) => param.startsWith('enc.'))).toBe(false);
    expect(result.bandWrites.some((write) => write.band === 5)).toBe(true);
  });
});
