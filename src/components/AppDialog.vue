<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { DialogState } from "../composables/useDialogs";

const props = defineProps<{ visible: boolean; state: DialogState | null }>();
const emit = defineEmits<{ settle: [value: string | boolean | null] }>();

const promptValue = ref("");
const dialogElement = ref<HTMLElement | null>(null);
const primaryButton = ref<HTMLButtonElement | null>(null);
const promptInput = ref<HTMLInputElement | null>(null);

watch(() => props.state, (state) => {
  promptValue.value = state?.defaultValue || "";
  void nextTick(() => {
    if (state?.kind === "prompt") promptInput.value?.focus();
    else primaryButton.value?.focus();
  });
});

function accept() {
  const state = props.state;
  if (!state) return;
  if (state.kind === "confirm") emit("settle", true);
  else if (state.kind === "prompt") emit("settle", promptValue.value.trim() || null);
  else emit("settle", null);
}

function cancel() {
  const state = props.state;
  emit("settle", state?.kind === "confirm" ? false : null);
}

function onKeydown(event: KeyboardEvent) {
  if (!props.visible || !props.state) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancel();
    return;
  }
  if (event.key === "Tab" && dialogElement.value) {
    const focusable = Array.from(
      dialogElement.value.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)"),
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }
}

onMounted(() => window.addEventListener("keydown", onKeydown, true));
onUnmounted(() => window.removeEventListener("keydown", onKeydown, true));
</script>

<template>
  <div v-if="visible && state" class="app-dialog-backdrop" @click.self="cancel">
    <section ref="dialogElement" class="app-dialog" role="dialog" aria-modal="true" :aria-label="state.title">
      <div class="app-dialog-head">
        <span class="eyebrow">APEX TERM</span>
        <h2>{{ state.title }}</h2>
      </div>
      <p class="app-dialog-message">{{ state.message }}</p>
      <input
        v-if="state.kind === 'prompt'"
        ref="promptInput"
        v-model="promptValue"
        class="app-dialog-input"
        :placeholder="state.placeholder"
        @keydown.enter.prevent="accept"
      />
      <div class="app-dialog-actions">
        <button v-if="state.kind !== 'alert'" class="secondary-button" type="button" @click="cancel">{{ state.cancelLabel }}</button>
        <button ref="primaryButton" :class="state.danger ? 'danger-button' : 'primary-button'" type="button" @click="accept">{{ state.confirmLabel }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.app-dialog-backdrop {
  position: fixed;
  z-index: 60;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 22px;
  background: var(--overlay);
  -webkit-backdrop-filter: blur(9px) saturate(115%);
  backdrop-filter: blur(9px) saturate(115%);
}
.app-dialog {
  width: min(100%, 400px);
  padding: 22px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  color: var(--text);
  background: var(--sidebar);
  box-shadow: var(--shadow-lg);
  animation: dialog-in .16s ease-out both;
}
@keyframes dialog-in { from { opacity: 0; transform: translateY(8px) scale(.99); } to { opacity: 1; transform: none; } }
.app-dialog-head { margin-bottom: 14px; }
.app-dialog-head h2 { margin: 4px 0 0; font-size: 16px; font-weight: 650; }
.app-dialog-message { margin: 0; color: var(--text-soft); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.app-dialog-input {
  width: 100%;
  height: 38px;
  margin-top: 14px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  outline: none;
  color: var(--text);
  background: var(--surface);
  font-size: 12px;
}
.app-dialog-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.app-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--border); }
.app-dialog-actions button { min-width: 76px; }
</style>
