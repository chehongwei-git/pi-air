/** 组合输入的回车用于选词，229 为旧 WebView 的兜底。Shift + Enter 保留编辑器换行。 */
export function shouldSubmitOnEnter(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'isComposing' | 'keyCode'>,
  composing = false,
): boolean {
  return (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    !composing
  );
}
