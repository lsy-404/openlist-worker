<script setup lang="ts">
import { computed, useId } from "vue"
import { useI18n } from "vue-i18n"
import {
  FluentButton,
  FluentField,
  FluentNumberField,
  FluentPasswordField,
  FluentSelect,
  FluentSvgIcon,
  FluentSwitch,
  FluentTextArea,
  type FluentSelectOption,
} from "@platform-kit/fluent/vue"
import { api } from "@/api"
import { askFolder } from "@/stores/dialogs"
import { passwordFor } from "@/stores/passwords"
import { icons } from "@/utils/icons"
import { normalizePath, parentPath } from "@/utils/path"

defineOptions({ inheritAttrs: false })

const props = withDefaults(
  defineProps<{
    kind?: "text" | "number" | "select" | "switch" | "textarea" | "password" | "path"
    label: string
    help?: string
    error?: string
    options?: readonly FluentSelectOption[]
  }>(),
  { kind: "text", help: undefined, error: undefined, options: () => [] },
)
const model = defineModel<string | number | boolean | null>()

const { t } = useI18n()

const id = useId()
const describedBy = computed(() => (props.error ? `${id}-error` : props.help ? `${id}-help` : undefined))

const text = computed({
  get: () => (model.value == null ? "" : String(model.value)),
  set: (value: string) => (model.value = value),
})
const num = computed({
  get: () => (typeof model.value === "number" ? model.value : null),
  set: (value: number | null) => (model.value = value),
})
const flag = computed({
  get: () => model.value === true,
  set: (value: boolean) => (model.value = value),
})

// Nearest listable folder at or above the typed value, so the chooser opens somewhere valid
async function browseStart(value: string): Promise<string> {
  let path = value.trim().startsWith("/") ? normalizePath(value.trim()) : "/"
  while (path !== "/") {
    try {
      await api.fsDirs(path, passwordFor(path))
      return path
    } catch {
      path = parentPath(path)
    }
  }
  return "/"
}

async function browse() {
  const start = await browseStart(text.value)
  await askFolder({
    title: t("admin.path.title"),
    confirmLabel: t("admin.path.choose"),
    start,
    blocked: () => null,
    run: async (path) => {
      model.value = path
    },
  })
}
</script>

<template>
  <div class="form-field">
    <FluentSwitch v-if="kind === 'switch'" v-model="flag" :label="label" :aria-describedby="describedBy" v-bind="$attrs" />
    <FluentSelect v-else-if="kind === 'select'" v-model="text" :label="label" :options="options" :aria-describedby="describedBy" v-bind="$attrs" />
    <FluentNumberField v-else-if="kind === 'number'" v-model="num" :label="label" :invalid="!!error" :aria-describedby="describedBy" v-bind="$attrs" />
    <FluentPasswordField v-else-if="kind === 'password'" v-model="text" :label="label" :invalid="!!error" :aria-describedby="describedBy" v-bind="$attrs" />
    <FluentTextArea v-else-if="kind === 'textarea'" v-model="text" :label="label" :invalid="!!error" :aria-describedby="describedBy" v-bind="$attrs" />
    <div v-else-if="kind === 'path'" class="form-field__path">
      <FluentField v-model="text" :label="label" :invalid="!!error" :aria-describedby="describedBy" v-bind="$attrs" />
      <FluentButton type="button" icon-only :disabled="$attrs.disabled === '' || $attrs.disabled === true" :aria-label="t('admin.path.browse')" :title="t('admin.path.browse')" @click="browse">
        <FluentSvgIcon :svg="icons.folderOpen" :size="20" />
      </FluentButton>
    </div>
    <FluentField v-else v-model="text" :label="label" :invalid="!!error" :aria-describedby="describedBy" v-bind="$attrs" />
    <p v-if="error" :id="`${id}-error`" class="form-field__error" role="alert">{{ error }}</p>
    <p v-else-if="help" :id="`${id}-help`" class="form-field__help">{{ help }}</p>
  </div>
</template>

<style scoped>
.form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.form-field__path {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.form-field__path > :first-child {
  flex: 1;
  min-width: 0;
}
.form-field__help,
.form-field__error {
  margin: 0;
  font-size: 0.8rem;
}
.form-field__help {
  color: var(--fluent-muted);
}
.form-field__error {
  color: var(--fluent-danger-text, var(--fluent-danger));
}
</style>
