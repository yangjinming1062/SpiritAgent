import { atom } from 'nanostores'

import { persistString, storedString } from '@/shared/lib/storage'

import { type Locale, normalizeLocale } from '../strings/locales'

const LOCALE_STORAGE_KEY = 'da.locale'

export const $locale = atom<Locale>(normalizeLocale(storedString(LOCALE_STORAGE_KEY)))

export function applyLocale(language: string | null): void {
  const next = normalizeLocale(language)

  if (next !== $locale.get()) {
    $locale.set(next)
    persistString(LOCALE_STORAGE_KEY, next)
  }
}

export function initLocaleSync(): () => void {
  return $locale.subscribe(locale => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
  })
}
