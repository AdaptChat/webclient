import {isTauri} from "@tauri-apps/api/core";
import {toast} from "solid-toast";
import {t} from "../i18n";

/**
 * Checks for updates of the desktop app, and offers to install them.
 */
export async function checkForUpdates() {
  if (!isTauri()) return

  const {check} = await import("@tauri-apps/plugin-updater")
  const update = await check().catch(e => console.warn('Failed to check for updates', e))
  if (!update) return

  const {ask} = await import("@tauri-apps/plugin-dialog")
  if (!await ask(t('updater.available', { version: update.version }), { title: 'Adapt', kind: 'info' })) return

  await toast.promise(update.downloadAndInstall(), {
    loading: t('updater.installing'),
    success: t('updater.installed'),
    error: (e) => `${t('updater.failed')}: ${e}`,
  })
  const {relaunch} = await import("@tauri-apps/plugin-process")
  await relaunch()
}
