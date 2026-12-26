/* 渲染层唯一的单位换算：物理/规则用毫米，three.js 用米。 */
export const U = 0.001;
export const m = (mm: number): number => mm * 0.001;
