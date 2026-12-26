/* 交叉审查回归：玩家名 / 犯规原因拼进 innerHTML 前必须转义（好友房对手可自选名字 → 存储型 XSS） */
import { describe, test, expect } from 'vitest';
import { esc } from '../src/ui/hud';

describe('hud.esc：innerHTML 转义', () => {
  test('尖括号 / 引号 / & 被转义，名字不再形成标签', () => {
    expect(esc('<svg onload=alert(1)>')).toBe('&lt;svg onload=alert(1)&gt;');
    expect(esc('"a" & \'b\'')).toBe('&quot;a&quot; &amp; &#39;b&#39;');
  });

  test('普通中文名原样保留', () => {
    expect(esc('小刘')).toBe('小刘');
    expect(esc('AI（进阶）')).toBe('AI（进阶）');
  });

  test('非字符串输入也安全（数字 / null / undefined）', () => {
    expect(esc(0)).toBe('0');
    expect(esc(null)).toBe('null');
    expect(esc(undefined)).toBe('undefined');
  });
});
