import { resolveLocale } from './i18n.ts'
import type { ExplorerSettings } from './protocol.ts'

export type SettingsPatch = Partial<Pick<ExplorerSettings,
  'language' | 'tempProjectGraceMinutes' | 'autoBridgeLocalFolders' | 'showHiddenFiles'>>

export class PanelSettings {
  private pending: SettingsPatch[] = []
  settled: Promise<void> = Promise.resolve()

  constructor(public saved: ExplorerSettings, private readonly changed: () => void) {}

  visible(systemLocale: string): ExplorerSettings {
    const next: ExplorerSettings = Object.assign({}, this.saved, ...this.pending)
    if (next.language !== this.saved.language) next.locale = resolveLocale(next.language, systemLocale)
    return next
  }

  receive(settings: ExplorerSettings) {
    this.saved = settings
    this.changed()
  }

  write(patch: SettingsPatch, save: (patch: SettingsPatch) => Promise<ExplorerSettings>) {
    this.pending.push(patch)
    this.changed()
    // 按点击顺序写入。一次写入失败只撤销该次修改，后续操作仍会生效。
    const write = this.settled.then(async () => {
      try {
        this.saved = await save(patch)
      } finally {
        this.pending.shift()
        this.changed()
      }
    })
    this.settled = write.catch(() => {})
    return write
  }
}
