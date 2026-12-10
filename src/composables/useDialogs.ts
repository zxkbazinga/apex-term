import { ref } from "vue";

/** 统一替代 window.alert / confirm / prompt，避免系统弹窗与自绘界面割裂。 */
export type DialogKind = "alert" | "confirm" | "prompt";

export type DialogState = {
  kind: DialogKind;
  title: string;
  message: string;
  danger: boolean;
  confirmLabel: string;
  cancelLabel: string;
  placeholder: string;
  defaultValue: string;
};

export type DialogOptions = Partial<DialogState> & { message: string };

export function createDialogs() {
  const visible = ref(false);
  const state = ref<DialogState | null>(null);
  let settleFn: ((value: string | boolean | null) => void) | null = null;

  function show(options: DialogOptions): Promise<string | boolean | null> {
    state.value = {
      kind: "alert",
      title: "提示",
      danger: false,
      confirmLabel: "确定",
      cancelLabel: "取消",
      placeholder: "",
      defaultValue: "",
      ...options,
    };
    visible.value = true;
    return new Promise((resolve) => { settleFn = resolve; });
  }

  function settle(value: string | boolean | null) {
    const kind = state.value?.kind;
    visible.value = false;
    state.value = null;
    const resolve = settleFn;
    settleFn = null;
    if (!resolve) return;
    if (kind === "confirm") resolve(Boolean(value));
    else resolve(value);
  }

  function alert(message: string, title = "提示") {
    return show({ kind: "alert", message, title });
  }

  function confirm(message: string, options: Partial<DialogState> = {}): Promise<boolean> {
    return show({ kind: "confirm", message, ...options }) as Promise<boolean>;
  }

  function prompt(message: string, options: Partial<DialogState> = {}): Promise<string | null> {
    return show({ kind: "prompt", message, ...options }) as Promise<string | null>;
  }

  return { visible, state, alert, confirm, prompt, settle };
}
