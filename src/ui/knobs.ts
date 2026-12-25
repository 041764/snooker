/* 触摸目标的超集：页面内测试只读自己写的属性，不需要 THREE 类型。 */
export interface Knobs {
  onPointerDown?: (e: PointerEvent) => void;
  onPointerMove?: (e: PointerEvent) => void;
  onPointerUp?: (e: PointerEvent) => void;
  onPointerCancel?: (e: PointerEvent) => void;
  onWheel?: (e: WheelEvent) => void;
  onKeyDown?: (e: KeyboardEvent) => void;
  onKeyUp?: (e: KeyboardEvent) => void;
  onBlur?: () => void;
  onResize?: () => void;
  onPointerLockChange?: (locked: boolean) => void;
  requestLock?: () => void;
}
