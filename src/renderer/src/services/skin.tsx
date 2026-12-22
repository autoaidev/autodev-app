import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'

/**
 * Skin — the app-wide look-and-layout selection, a sibling of the light/dark
 * theme (services/theme). A THEME picks the palette's brightness; a SKIN picks the
 * whole design language:
 *
 *   • 'classic' — the app as it has always looked (default). Nothing in ui/theme.css
 *     is touched for it: no `data-skin` rule matches, so every token keeps its value.
 *   • 'modern'  — a calm, rounded, chat-first look. Its tokens live in
 *     ui/skins/modern.css under `:root[data-skin='modern']`, and the few places that
 *     need different STRUCTURE (the left sidebar, the agent chat) branch on useSkin().
 *
 * Applying = stamping `data-skin` on <html>, exactly like `data-theme`, so a skin
 * change repaints the running app with no restart. Skin and theme are independent:
 * each skin supplies both a dark and a light palette.
 *
 * Persisted in the same app-settings file as the theme (getSettings/setSettings).
 * The last value is also mirrored to localStorage so the right layout paints on the
 * first frame of the next launch, before the settings read resolves.
 */
export type SkinId = 'classic' | 'modern'

export const SKINS: { id: SkinId; label: string; hint: string }[] = [
  { id: 'classic', label: 'Classic', hint: 'The original AutoDev look: top navigation and dense panels.' },
  { id: 'modern', label: 'Modern', hint: 'A calm, rounded, chat-first look with your agents in a sidebar.' }
]

const CACHE_KEY = 'autodev.skin'

const normalise = (v: unknown): SkinId => (v === 'modern' ? 'modern' : 'classic')

function cached(): SkinId {
  try {
    return normalise(window.localStorage.getItem(CACHE_KEY))
  } catch {
    return 'classic'
  }
}

/** Stamp the skin on <html> so the `:root[data-skin=…]` token blocks apply. */
function apply(skin: SkinId): void {
  if (typeof document !== 'undefined') document.documentElement.setAttribute('data-skin', skin)
  try {
    window.localStorage.setItem(CACHE_KEY, skin)
  } catch {
    /* storage unavailable: the settings file is still the source of truth */
  }
}

export interface SkinState {
  skin: SkinId
  /** true once the persisted skin has been read */
  loaded: boolean
  /** persist + apply a new skin app-wide, live */
  setSkin: (s: SkinId) => void
}

const SkinContext = createContext<SkinState>({ skin: 'classic', loaded: false, setSkin: () => {} })

export function useSkin(): SkinState {
  return useContext(SkinContext)
}

export function SkinProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [skin, setSkinState] = useState<SkinId>(() => {
    const s = cached()
    apply(s)
    return s
  })
  const [loaded, setLoaded] = useState(false)

  // The settings file is authoritative; the localStorage mirror only avoids a flash.
  useEffect(() => {
    let live = true
    void window.api
      .getSettings()
      .then((s) => {
        if (!live) return
        const v = normalise(s?.skin)
        setSkinState(v)
        apply(v)
      })
      .catch(() => {
        /* missing/corrupt settings: keep what is already applied */
      })
      .finally(() => {
        if (live) setLoaded(true)
      })
    return () => {
      live = false
    }
  }, [])

  const setSkin = useCallback((s: SkinId) => {
    const v = normalise(s)
    setSkinState(v)
    apply(v)
    void window.api.setSettings({ skin: v }).catch(() => {})
  }, [])

  // Stable value: a fresh object every render would re-render every useSkin() consumer.
  const value = useMemo(() => ({ skin, loaded, setSkin }), [skin, loaded, setSkin])
  return <SkinContext.Provider value={value}>{children}</SkinContext.Provider>
}
