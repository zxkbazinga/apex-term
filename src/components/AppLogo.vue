<script setup lang="ts">
const props = withDefaults(defineProps<{ size?: number }>(), { size: 96 });
</script>

<template>
  <svg
    class="app-logo"
    :width="props.size"
    :height="props.size"
    viewBox="0 0 1024 1024"
    role="img"
    aria-label="Apex Term"
  >
    <rect class="app-logo-bg" x="16" y="16" width="992" height="992" rx="240" />
    <path class="app-logo-chevron" d="M256 256 L512 512 L256 768" fill="none" stroke-width="120" stroke-linecap="round" stroke-linejoin="round" />
    <rect class="app-logo-cursor" x="560" y="624" width="224" height="120" rx="24" />
  </svg>
</template>

<style scoped>
.app-logo { display: block; flex: 0 0 auto; }
.app-logo-bg { fill: var(--logo-bg, #0f1213); stroke: var(--logo-border, #242b2d); stroke-width: 16; }
.app-logo-chevron { stroke: var(--logo-ink, #ffffff); }
.app-logo-cursor { fill: var(--logo-accent, #6fd39a); }
</style>
