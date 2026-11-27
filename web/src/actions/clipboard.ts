import { t } from "@/i18n"
import { browseIcons, icons } from "@/utils/icons"
import { clipboard, pasteInto, stash } from "@/browse/clipboard"
import { registerAction, type ActionContext } from "./registry"

const targets = (ctx: ActionContext) => (ctx.surface === "selection" ? ctx.selection : [ctx.entry])
const onEntries = (ctx: ActionContext) => ctx.surface !== "toolbar"

registerAction({
  id: "clip-cut",
  label: () => t("explorer.command.cut"),
  icon: browseIcons.cut,
  order: 45,
  when: (ctx) => onEntries(ctx) && ctx.caps.move,
  run: (ctx) => stash("cut", ctx.dir, targets(ctx)),
})

registerAction({
  id: "clip-copy",
  label: () => t("explorer.command.copy"),
  icon: icons.copy,
  order: 46,
  when: (ctx) => onEntries(ctx) && ctx.caps.copy,
  run: (ctx) => stash("copy", ctx.dir, targets(ctx)),
})

// Pastes into the folder on screen from the toolbar, or into a folder entry from its menu
registerAction({
  id: "clip-paste",
  label: (ctx) => t(ctx.surface === "toolbar" ? "explorer.command.paste" : "explorer.command.pasteInto"),
  icon: browseIcons.clipboardPaste,
  order: 47,
  when: (ctx) =>
    ctx.kind === "folder" &&
    ctx.surface !== "selection" &&
    !!clipboard.mode &&
    clipboard.entries.length > 0 &&
    (clipboard.mode === "cut" ? ctx.caps.move : ctx.caps.copy),
  run: (ctx) => pasteInto(ctx.path, ctx.refresh),
})
