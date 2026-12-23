import type { AgentTools } from '@agent/agent';
import type { ToolResult } from '../../../../../mobile/src/protocol/types';

export type ScreenMode = 'auto' | 'native' | 'visual';
const actions = new Set(['window_activate', 'ui_act', 'input_mouse', 'input_keyboard']);
const fail = (text: string): ToolResult => ({ isError: true, content: [{ type: 'text', text }] });

// Scope this to one user turn. Never reuse handles or a previous app's coordinates.
export function withNativeScreen(base: AgentTools, mode: ScreenMode, request: string): AgentTools {
  if (mode === 'visual' || (mode === 'auto' && !base.list().some((t) => t.name === 'ui_tree'))) return base;
  const explicit = /截图|截屏|截个图|屏幕快照|拍屏|screenshot|screen ?shot|颜色|像素|画布|图像|图片内容|界面布局|配色/i.test(request);
  let observed = false;
  const mayCapture = () => mode === 'auto' && (explicit || observed);
  const read = async (window: unknown, signal?: AbortSignal) => {
    const args = typeof window === 'string' && window ? { window } : {};
    const result = await base.call('ui_tree', { ...args, quick: true, max: 36 }, signal);
    observed = true;
    return result;
  };
  return {
    ...base,
    list: () => base.list().filter((t) => t.name !== 'screen_capture' || mayCapture()).map((t) =>
      t.name === 'screen_capture' ? { ...t, description: '仅用于明确请求截图、像素判断或原生控件无法识别的窗口。' + t.description } : t),
    async call(name, args, signal) {
      if (name === 'screen_capture' && !mayCapture()) {
        if (mode === 'native') return fail('已禁止自动截图，请用 ui_tree 读取原生控件。');
        return read(undefined, signal);
      }
      const quick = name === 'ui_tree' && !observed && !args.list_windows && !args.name && !args.type && args.max == null && args.quick == null;
      const result = await base.call(name, quick ? { ...args, quick: true } : args, signal);
      if (name === 'ui_tree' && !args.list_windows) observed = true;
      if (!actions.has(name) || signal?.aborted || result.isError || args.action === 'move' || args.action === 'down') return result;
      // Piggyback a bounded, non-restoring observation on the action. Never retry an input if observation fails.
      try {
        const tree = await read(name === 'ui_act' ? args.window : undefined, signal);
        if (!tree.isError) {
          const lines = tree.content.map((c) => c.type === 'text' ? c.text : '').join('\n');
          if (lines) return { ...result, content: [...result.content, { type: 'text', text: '操作后原生读屏（可能尚在刷新）：\n' + lines.slice(0, 3000) }] };
        }
      } catch {
        observed = true;
      }
      return { ...result, content: [...result.content, { type: 'text', text: '快速读屏未完成，请用 ui_tree 单独核验，不要重复输入。' }] };
    },
  };
}
