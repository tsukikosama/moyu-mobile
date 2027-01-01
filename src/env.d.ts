/// <reference types="vite/client" />

interface BundledChangelogItem {
  version: string
  title: string
  publishedAt: string
  notes: string
  url: string
}

declare const __APP_VERSION__: string
declare const __APP_BUILD__: number
declare const __APP_CHANGELOG__: BundledChangelogItem[]
