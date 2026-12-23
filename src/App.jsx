import { useEffect, useId, useRef, useState } from 'react'
import { supabase } from './supabaseClient'
import imageCompression from 'browser-image-compression'
import './App.css'

const TYPES = ['Manga', 'Manhua', 'Manhwa']
const STATUSES = ['Reading', 'Plan to Read', 'On Hold', 'Completed']
const SORT_OPTIONS = [
  { value: 'title-asc', label: 'Title A–Z' },
  { value: 'title-desc', label: 'Title Z–A' },
  { value: 'chapter-desc', label: 'Highest chapter' },
  { value: 'chapter-asc', label: 'Lowest chapter' },
  { value: 'type', label: 'Type' },
  { value: 'status', label: 'Status' },
]
const TYPE_OPTIONS = TYPES.map(t => ({ value: t, label: t }))
const STATUS_OPTIONS = STATUSES.map(s => ({ value: s, label: s }))
const PREFS_KEY = 'nexuslist-shelf-prefs-v1'
// Filter chips start collapsed on phones (they ate half the first screen)
// and expanded on wider screens; the user's toggle choice is then remembered.
const defaultFiltersOpen = () =>
  typeof window !== 'undefined' && window.matchMedia('(min-width: 44.01rem)').matches
const DEFAULT_PREFS = { viewMode: 'grid', sortBy: 'title-asc', statusFilter: 'All', typeFilter: 'All', filtersOpen: null }

// View/sort/filter choices survive reloads. Anything unexpected in storage
// (old values, hand-edited JSON, private-mode errors) falls back to defaults.
function loadShelfPrefs() {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    if (!raw) return DEFAULT_PREFS
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PREFS
    // Map the pre-bundle sort values onto their new equivalents.
    const legacySort = { title: 'title-asc', chapter: 'chapter-desc' }
    const sortBy = legacySort[parsed.sortBy] || parsed.sortBy
    return {
      viewMode: ['grid', 'list'].includes(parsed.viewMode) ? parsed.viewMode : DEFAULT_PREFS.viewMode,
      sortBy: SORT_OPTIONS.some(o => o.value === sortBy) ? sortBy : DEFAULT_PREFS.sortBy,
      statusFilter: ['All', ...STATUSES].includes(parsed.statusFilter) ? parsed.statusFilter : DEFAULT_PREFS.statusFilter,
      typeFilter: ['All', ...TYPES].includes(parsed.typeFilter) ? parsed.typeFilter : DEFAULT_PREFS.typeFilter,
      filtersOpen: typeof parsed.filtersOpen === 'boolean' ? parsed.filtersOpen : null,
    }
  } catch {
    return DEFAULT_PREFS
  }
}

const chapterValue = (item) => {
  const value = parseFloat(item.current_chapter)
  return Number.isFinite(value) ? value : 0
}
const itemStatus = (item) => item.status || 'Reading'
const itemType = (item) => item.type || 'Manga'

// First real letter/digit of the title for cover placeholders. Skips emoji
// and punctuation (charAt(0) on "🔥 DEATH NOTE" produced a broken glyph).
function coverInitial(title) {
  const match = (title || '').match(/[\p{L}\p{N}]/u)
  return match ? match[0].toUpperCase() : '?'
}

// Huge chapter numbers ("Ch 123456.5") get a smaller stepper font so the
// value never pushes the + button out of the card.
const stepperValueClass = (item) =>
  `stepper-value${String(item.current_chapter ?? 0).length >= 7 ? ' stepper-value-long' : ''}`

// Shelf titles are a single truncated line so long names can't stretch
// cards/rows unevenly. When (and only when) the title is actually cut off,
// hovering or keyboard-focusing it shows the full name in a tooltip.
// The button's text is still the full title, so screen readers get it all;
// the tooltip is aria-hidden to avoid reading it twice. The native title
// attribute is deliberately not used — it would double up with this one.
// Touch has no hover: tapping opens the detail overlay, where the full
// title wraps. Position is fixed + clamped so the tooltip can never push
// past the viewport edge at any width.
function SeriesTitle({ title, className, onClick }) {
  const buttonRef = useRef(null)
  const [tip, setTip] = useState(null)

  const hide = () => setTip(null)

  useEffect(() => {
    if (!tip) return undefined
    // Keyboard focus scrolls the title into view, which would dismiss the
    // tooltip the instant it appears — ignore scrolls right after showing.
    const shownAt = Date.now()
    const dismiss = () => { if (Date.now() - shownAt > 300) setTip(null) }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [tip])

  const show = (fromHover) => {
    if (fromHover && !window.matchMedia('(hover: hover)').matches) return
    const el = buttonRef.current
    if (!el || el.scrollWidth <= el.clientWidth + 1) return
    const rect = el.getBoundingClientRect()
    const width = Math.min(320, window.innerWidth - 32)
    const left = Math.max(16, Math.min(rect.left, window.innerWidth - 16 - width))
    const below = rect.top < 140
    setTip({ left, top: below ? rect.bottom + 8 : rect.top - 8, width, below })
  }

  return (
    <>
      <button
        type="button"
        ref={buttonRef}
        className={className}
        onClick={() => { hide(); onClick() }}
        onMouseEnter={() => show(true)}
        onMouseLeave={hide}
        onFocus={() => show(false)}
        onBlur={hide}
      >
        {title}
      </button>
      {tip && (
        <span
          className={`title-tooltip${tip.below ? ' title-tooltip-below' : ''}`}
          style={{ left: tip.left, top: tip.top, maxWidth: tip.width }}
          aria-hidden="true"
        >
          {title}
        </span>
      )}
    </>
  )
}

// Custom dropdown replacing every native <select>: the browser's own arrow
// sat jammed against the pill edge and its options list rendered in OS
// style, clashing with the themed UI. This one matches the theme picker
// panel (tokens, radius, shadow) in all themes + custom accent, with a
// balanced chevron inset. Full listbox keyboard pattern: arrows/Home/End
// move, Enter/Space select, Escape closes and refocuses the button,
// type-ahead jumps by first letters, outside click / Tab close.
function Dropdown({ value, options, onChange, ariaLabel, variant = 'field' }) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [dropUp, setDropUp] = useState(false)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const typeaheadRef = useRef({ text: '', at: 0 })
  const listId = useId()
  const selectedIndex = Math.max(0, options.findIndex(o => o.value === value))
  const current = options[selectedIndex]

  const openPanel = (index = selectedIndex) => {
    // Flip above the button when there isn't room below (e.g. card edit
    // near the bottom of the screen) but there is room above.
    const rect = buttonRef.current?.getBoundingClientRect()
    if (rect) {
      const panelHeight = options.length * 42 + 14
      setDropUp(rect.bottom + panelHeight > window.innerHeight - 12 && rect.top > panelHeight)
    }
    setActiveIndex(index)
    setOpen(true)
  }
  const close = (refocus = false) => {
    setOpen(false)
    if (refocus) buttonRef.current?.focus()
  }
  const choose = (index) => {
    onChange(options[index].value)
    close(true)
  }

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const onKeyDown = (e) => {
    const last = options.length - 1
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        if (open) setActiveIndex(i => Math.min(last, i + 1))
        else openPanel()
        break
      case 'ArrowUp':
        e.preventDefault()
        if (open) setActiveIndex(i => Math.max(0, i - 1))
        else openPanel()
        break
      case 'Home':
        if (open) { e.preventDefault(); setActiveIndex(0) }
        break
      case 'End':
        if (open) { e.preventDefault(); setActiveIndex(last) }
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (open) choose(activeIndex)
        else openPanel()
        break
      case 'Escape':
        // stopPropagation so Escape closes only the dropdown, not e.g. the
        // detail overlay the dropdown sits in.
        if (open) { e.preventDefault(); e.stopPropagation(); close(true) }
        break
      case 'Tab':
        if (open) setOpen(false)
        break
      default: {
        // Type-ahead: jump to the next option starting with what's typed.
        if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) break
        const now = Date.now()
        const buffer = now - typeaheadRef.current.at < 600 ? typeaheadRef.current.text + e.key : e.key
        typeaheadRef.current = { text: buffer, at: now }
        const start = open ? activeIndex + 1 : selectedIndex + 1
        const order = options.map((_, i) => (start + i) % options.length)
        const hit = order.find(i => options[i].label.toLowerCase().startsWith(buffer.toLowerCase()))
        if (hit !== undefined) {
          if (open) setActiveIndex(hit)
          else onChange(options[hit].value)
        }
      }
    }
  }

  return (
    <div className={`dropdown dropdown-${variant}`} ref={rootRef}>
      <button
        type="button"
        ref={buttonRef}
        className="dropdown-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
        aria-label={`${ariaLabel}: ${current.label}`}
        onClick={() => (open ? close() : openPanel())}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => { if (e.key === ' ') e.preventDefault() }}
      >
        <span className="dropdown-label">{current.label}</span>
        <svg className="dropdown-chevron" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
          <path d="M3 5.25 7 9.25 11 5.25" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <ul
          className={`dropdown-panel${dropUp ? ' dropdown-panel-up' : ''}`}
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((option, i) => (
            <li
              key={option.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === selectedIndex}
              className={[
                'dropdown-option',
                i === selectedIndex ? 'dropdown-option-selected' : '',
                i === activeIndex ? 'dropdown-option-active' : '',
              ].join(' ')}
              onMouseEnter={() => setActiveIndex(i)}
              onClick={() => choose(i)}
            >
              <span className="dropdown-check" aria-hidden="true">{i === selectedIndex ? '✓' : ''}</span>
              <span className="dropdown-option-label">{option.label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// Forgiving title search: case, hyphens/punctuation, accents and word order
// don't matter, partial words match, and longer words tolerate a 1-letter typo.
// "solo leveling" and "sololeveling" both find "Solo-Leveling";
// "omni read" finds "Omniscient Reader"; "bersek" finds "Berserk".
function normalizeForSearch(text) {
  return (text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents/diacritics
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ') // hyphens, apostrophes, colons… become spaces
    .trim()
    .replace(/\s+/g, ' ')
}

function editDistanceAtMostOne(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else { i++; j++ }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

function matchesSearch(title, query) {
  const normalizedQuery = normalizeForSearch(query)
  if (!normalizedQuery) return true
  const normalizedTitle = normalizeForSearch(title)
  if (!normalizedTitle) return false
  // Space-removed comparison: "sololeveling" matches "Solo-Leveling".
  if (normalizedTitle.replace(/ /g, '').includes(normalizedQuery.replace(/ /g, ''))) return true
  const titleTokens = normalizedTitle.split(' ')
  // Every query word must match some title word, in any order.
  return normalizedQuery.split(' ').every(queryToken =>
    titleTokens.some(titleToken =>
      titleToken === queryToken ||
      titleToken.startsWith(queryToken) ||
      (queryToken.length >= 3 && titleToken.includes(queryToken)) ||
      // Typo tolerance only as a fallback, and only for longer words,
      // so short queries don't fuzzy-match half the shelf.
      (queryToken.length >= 5 && editDistanceAtMostOne(queryToken, titleToken)),
    ),
  )
}

const THEME_KEY = 'nexuslist-theme'
const ACCENT_KEY = 'nexuslist-accent'

// Curated themes. Ink (dark) + Paper (light) are the original pair; the
// rest are full token sets in App.css under [data-theme='...']. bg/raised/
// surface/accent here drive the picker swatches, theme-color meta and the
// custom-accent contrast derivation — keep them in sync with App.css.
const THEMES = [
  { id: 'ink', name: 'Ink', mode: 'dark', bg: '#131110', raised: '#1a1714', surface: '#211c18', accent: '#ff5c39' },
  { id: 'paper', name: 'Paper', mode: 'light', bg: '#f6f0e6', raised: '#fffaf1', surface: '#efe5d5', accent: '#c93a1e' },
  { id: 'midnight', name: 'Midnight', mode: 'dark', bg: '#0a0e1f', raised: '#121831', surface: '#171f42', accent: '#8b7cff' },
  { id: 'sakura', name: 'Sakura', mode: 'light', bg: '#fdf1f3', raised: '#fffafb', surface: '#f9e2e8', accent: '#b81f52' },
  { id: 'forest', name: 'Forest', mode: 'dark', bg: '#0d1712', raised: '#14231a', surface: '#1a2e21', accent: '#7ed492' },
  { id: 'ocean', name: 'Ocean', mode: 'light', bg: '#eaf5f6', raised: '#f8fdfd', surface: '#d9ecec', accent: '#0a6e7e' },
  { id: 'sunset', name: 'Sunset', mode: 'dark', bg: '#1d1020', raised: '#2a1730', surface: '#371e3d', accent: '#ff9e5e' },
  { id: 'mono', name: 'Mono', mode: 'light', bg: '#f4f4f2', raised: '#ffffff', surface: '#e8e8e5', accent: '#1a1a1a' },
]
const themeById = (id) => THEMES.find(t => t.id === id) || THEMES[0]
// Pre-theme-system values: 'dark' meant Ink, 'light' meant Paper.
const LEGACY_THEMES = { dark: 'ink', light: 'paper' }
const resolveThemeId = (value) =>
  THEMES.some(t => t.id === value) ? value : LEGACY_THEMES[value] || null
const isValidAccent = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)

// --- Custom accent derivation ---------------------------------------------
// A picked accent is applied as inline CSS variables on <html>, layered over
// the theme tokens. Button text flips black/white by contrast, hover shifts
// lightness, and accent *text* (links, Continue reading) is nudged darker
// or lighter until it clears WCAG AA on the theme background — so even a
// pale yellow accent stays readable as text on a light theme.
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')
}
function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrastRatio(a, b) {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
function blendHex(fg, bg, alpha) {
  const f = hexToRgb(fg)
  const b = hexToRgb(bg)
  return rgbToHex(f.map((v, i) => alpha * v + (1 - alpha) * b[i]))
}
function rgbaString(hex, alpha) {
  const [r, g, b] = hexToRgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}
function shiftLightness(hex, delta) {
  const [r, g, b] = hexToRgb(hex).map(v => v / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) {
    const v = Math.min(1, Math.max(0, l + delta)) * 255
    return rgbToHex([v, v, v])
  }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
  else if (max === g) h = ((b - r) / d + 2) / 6
  else h = ((r - g) / d + 4) / 6
  const nextL = Math.min(1, Math.max(0, l + delta))
  const q = nextL < 0.5 ? nextL * (1 + s) : nextL + s - nextL * s
  const p = 2 * nextL - q
  const hue = (t) => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  return rgbToHex([hue(h + 1 / 3), hue(h), hue(h - 1 / 3)].map(v => v * 255))
}

const ACCENT_VARS = [
  '--accent', '--accent-strong', '--accent-hover', '--on-accent', '--accent-text', '--accent-soft',
  '--accent-border', '--accent-border-soft', '--accent-shadow',
  '--accent-shadow-strong', '--glow-accent', '--glow-accent-strong', '--focus',
]

function deriveAccentVars(accent, theme) {
  const dark = theme.mode === 'dark'
  const dir = dark ? 1 : -1
  // Mid-luminance accents (e.g. #777) can't reach AA with either black or
  // white text, so button surfaces use a slightly shifted "strong" variant;
  // the picked color itself stays exact for dots, borders and glows.
  let strong = accent
  for (let i = 0; i < 25; i++) {
    const best = Math.max(contrastRatio('#14100d', strong), contrastRatio('#ffffff', strong))
    if (best >= 4.6) break
    strong = shiftLightness(strong, dir * 0.02)
  }
  // Hover + button text chosen together so both states clear AA.
  let hover = strong
  let onAccent = '#ffffff'
  let bestScore = -1
  for (const shift of [dir * 0.07, dir * 0.04, -dir * 0.04, 0]) {
    const candidateHover = shiftLightness(strong, shift)
    for (const candidateText of ['#14100d', '#ffffff']) {
      const score = Math.min(contrastRatio(candidateText, strong), contrastRatio(candidateText, candidateHover))
      if (score > bestScore) {
        bestScore = score
        hover = candidateHover
        onAccent = candidateText
      }
    }
    if (bestScore >= 4.5) break
  }
  // Accent text must clear AA on bg, raised, and the soft Continue pill.
  const softBg = blendHex(accent, theme.raised, dark ? 0.14 : 0.12)
  let accentText = accent
  for (let i = 0; i < 40; i++) {
    const ok = [theme.bg, theme.raised, softBg].every(bg => contrastRatio(accentText, bg) >= 4.5)
    if (ok) break
    accentText = shiftLightness(accentText, dir * 0.03)
  }
  return {
    '--accent': accent,
    '--accent-strong': strong,
    '--accent-hover': hover,
    '--on-accent': onAccent,
    '--accent-text': accentText,
    '--accent-soft': rgbaString(accent, dark ? 0.14 : 0.12),
    '--accent-border': rgbaString(accent, 0.55),
    '--accent-border-soft': rgbaString(accent, 0.45),
    '--accent-shadow': rgbaString(accent, dark ? 0.28 : 0.22),
    '--accent-shadow-strong': rgbaString(accent, dark ? 0.35 : 0.28),
    '--glow-accent': rgbaString(accent, 0.1),
    '--glow-accent-strong': rgbaString(accent, 0.13),
    '--focus': accentText,
  }
}

// Initial theme/accent were already applied pre-paint by the inline script
// in index.html (saved choice, else OS preference). Read them back so React
// state and the DOM never disagree.
function initialTheme() {
  const applied = resolveThemeId(document.documentElement.dataset.theme)
  if (applied) return applied
  try {
    const saved = resolveThemeId(window.localStorage.getItem(THEME_KEY))
    if (saved) return saved
  } catch { /* storage unavailable */ }
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'paper' : 'ink'
}

function initialAccent() {
  try {
    const saved = window.localStorage.getItem(ACCENT_KEY)
    if (isValidAccent(saved)) return saved.toLowerCase()
  } catch { /* storage unavailable */ }
  return null
}

function ThemePicker({ theme, onSelectTheme, customAccent, onAccentChange, onResetAccent }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const panelId = useId()
  const current = themeById(theme)

  // Close on outside click or Escape (returning focus to the button).
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false)
    }
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setOpen(false)
        buttonRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div className="theme-picker" ref={rootRef}>
      <button
        type="button"
        ref={buttonRef}
        className="theme-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Theme: ${current.name}. Change theme`}
        title="Change theme"
        onClick={() => setOpen(v => !v)}
      >
        <span
          className="theme-current-dot"
          style={{ background: customAccent || current.accent }}
          aria-hidden="true"
        />
        Theme
      </button>
      {open && (
        <div className="theme-panel" id={panelId} role="dialog" aria-label="Choose a theme">
          <p className="theme-panel-title">Theme</p>
          <div className="theme-grid" role="radiogroup" aria-label="Color theme">
            {THEMES.map(t => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={theme === t.id}
                className={`theme-option${theme === t.id ? ' theme-option-selected' : ''}`}
                onClick={() => onSelectTheme(t.id)}
              >
                <span className="theme-swatches" aria-hidden="true">
                  <i style={{ background: t.bg }} />
                  <i style={{ background: t.surface }} />
                  <i style={{ background: t.accent }} />
                </span>
                <span className="theme-option-name">{t.name}</span>
                <span className="theme-option-meta">
                  {t.mode === 'dark' ? 'Dark' : 'Light'}
                  {theme === t.id && <span className="theme-option-check" aria-hidden="true">✓</span>}
                </span>
              </button>
            ))}
          </div>
          <div className="theme-custom">
            <span>Custom accent</span>
            <span className="theme-custom-row">
              <input
                type="color"
                value={customAccent || current.accent}
                onChange={(e) => onAccentChange(e.target.value)}
                aria-label="Pick a custom accent color"
              />
              <code>{(customAccent || current.accent).toUpperCase()}</code>
              <button
                type="button"
                className="btn btn-ghost btn-small"
                onClick={onResetAccent}
                disabled={!customAccent}
              >
                Reset
              </button>
            </span>
            <p className="hint">
              {customAccent
                ? 'Your accent is layered over this theme. Text colors adjust automatically to stay readable.'
                : 'Pick any color to recolor buttons, links and highlights on top of the theme.'}
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

function App() {
  const [theme, setTheme] = useState(initialTheme)
  const [customAccent, setCustomAccent] = useState(initialAccent)
  const [session, setSession] = useState(null)
  const [mangaList, setMangaList] = useState([])
  const [loading, setLoading] = useState(true)

  // Auth states
  const [isSignUp, setIsSignUp] = useState(false)
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authLoading, setAuthLoading] = useState(false)

  // Add-series form states
  const [showAddForm, setShowAddForm] = useState(false)
  const [title, setTitle] = useState('')
  const [type, setType] = useState('Manhwa')
  const [chapter, setChapter] = useState('1')
  const [status, setStatus] = useState('Reading')
  const [coverUrl, setCoverUrl] = useState('')
  const [uploading, setUploading] = useState(false)
  const [creationLinks, setCreationLinks] = useState([''])

  // Shelf display states (view/sort/filters restored from localStorage)
  const [initialPrefs] = useState(loadShelfPrefs)
  const [viewMode, setViewMode] = useState(initialPrefs.viewMode)
  const [sortBy, setSortBy] = useState(initialPrefs.sortBy)
  const [statusFilter, setStatusFilter] = useState(initialPrefs.statusFilter)
  const [typeFilter, setTypeFilter] = useState(initialPrefs.typeFilter)
  const [filtersOpen, setFiltersOpen] = useState(
    () => initialPrefs.filtersOpen ?? defaultFiltersOpen(),
  )
  const [searchQuery, setSearchQuery] = useState('')

  // Drag-and-drop visual flags
  const [isDraggingMain, setIsDraggingMain] = useState(false)
  const [draggingCardId, setDraggingCardId] = useState(null)
  const [isDraggingOverlay, setIsDraggingOverlay] = useState(false)

  // Inline card editing + full detail overlay states
  const [editingId, setEditingId] = useState(null)
  const [selectedSeriesPage, setSelectedSeriesPage] = useState(null)
  const [editFields, setEditFields] = useState({ title: '', type: '', current_chapter: 0, status: '', cover_url: '', reading_url: '' })
  const [pageEditLinks, setPageEditLinks] = useState([])

  // Rows are identified by their database id, never by title: two series
  // can share a title, and a rename must not break identity. If a row
  // somehow has no id, mutations fail visibly instead of guessing by title.
  function ensureRowId(item, action) {
    const id = item?.id
    if (id === null || id === undefined || id === '') {
      alert(`Couldn't ${action} "${item?.title || 'this series'}": it is missing its database id, so NexusList can't tell it apart from other series with the same title. Refresh the page and try again; if it keeps happening, check that the reading_list table has an id column.`)
      return null
    }
    return id
  }

  // Keep DOM theme, browser chrome color, color-scheme and any custom
  // accent variables in sync with state.
  useEffect(() => {
    const current = themeById(theme)
    const rootEl = document.documentElement
    rootEl.dataset.theme = theme
    rootEl.style.colorScheme = current.mode
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', current.bg)
    if (customAccent && isValidAccent(customAccent)) {
      const vars = deriveAccentVars(customAccent, current)
      for (const [name, value] of Object.entries(vars)) rootEl.style.setProperty(name, value)
    } else {
      for (const name of ACCENT_VARS) rootEl.style.removeProperty(name)
    }
  }, [theme, customAccent])

  // Until the user picks a theme explicitly, follow OS changes live.
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = (e) => {
      let saved = null
      try { saved = window.localStorage.getItem(THEME_KEY) } catch { /* ignore */ }
      if (!resolveThemeId(saved)) setTheme(e.matches ? 'paper' : 'ink')
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  function selectTheme(id) {
    if (!resolveThemeId(id)) return
    setTheme(id)
    try {
      window.localStorage.setItem(THEME_KEY, id)
    } catch {
      // Storage unavailable — theme still applies for this session.
    }
  }

  function changeAccent(value) {
    if (!isValidAccent(value)) return
    const accent = value.toLowerCase()
    setCustomAccent(accent)
    try {
      window.localStorage.setItem(ACCENT_KEY, accent)
    } catch {
      // Storage unavailable — accent still applies for this session.
    }
  }

  function resetAccent() {
    setCustomAccent(null)
    try {
      window.localStorage.removeItem(ACCENT_KEY)
    } catch {
      // Storage unavailable — nothing persisted to clear.
    }
  }

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session)
    })

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session)
    })

    return () => subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (session) {
      fetchManga()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session])

  useEffect(() => {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify({ viewMode, sortBy, statusFilter, typeFilter, filtersOpen }))
    } catch {
      // Storage unavailable (private mode, quota) — prefs just won't persist.
    }
  }, [viewMode, sortBy, statusFilter, typeFilter, filtersOpen])

  // Close the detail overlay with Escape, and stop the page behind it scrolling.
  useEffect(() => {
    if (!selectedSeriesPage) return
    const onKey = (e) => { if (e.key === 'Escape') setSelectedSeriesPage(null) }
    document.addEventListener('keydown', onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
    }
  }, [selectedSeriesPage])

  async function handleAuth(e) {
    e.preventDefault()
    if (!authEmail || !authPassword) return
    try {
      setAuthLoading(true)
      if (isSignUp) {
        const { error } = await supabase.auth.signUp({ email: authEmail, password: authPassword })
        if (error) throw error
        alert('Check your email for the confirmation link!')
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: authEmail, password: authPassword })
        if (error) throw error
      }
    } catch (error) {
      alert(error.message)
    } finally {
      setAuthLoading(false)
    }
  }

  async function handleLogout() {
    await supabase.auth.signOut()
    setMangaList([])
  }

  async function fetchManga() {
    try {
      setLoading(true)
      const { data, error } = await supabase
        .from('reading_list')
        .select('*')
      if (error) throw error
      setMangaList(data || [])

      if (selectedSeriesPage) {
        const liveMatch = selectedSeriesPage.id != null ? data.find(i => i.id === selectedSeriesPage.id) : null
        if (liveMatch) {
          setSelectedSeriesPage(liveMatch)
        }
      }
    } catch (error) {
      console.error('Error fetching data:', error.message)
    } finally {
      setLoading(false)
    }
  }

  function getFilenameFromUrl(url) {
    if (!url || !url.includes('/storage/v1/object/public/covers/')) return null
    return url.split('/storage/v1/object/public/covers/').pop()
  }

  async function deleteStorageFile(filename) {
    if (!filename) return
    try {
      const { error } = await supabase.storage.from('covers').remove([filename])
      if (error) throw error
    } catch (error) {
      console.error('Storage cleanup failed:', error.message)
    }
  }

  async function uploadCoverImage(file, mode = 'main') {
    try {
      setUploading(true)
      const options = { maxSizeMB: 0.05, maxWidthOrHeight: 500, useWebWorker: true, fileType: 'image/webp' }
      const compressedFile = await imageCompression(file, options)
      const fileName = `${session.user.id}/${Date.now()}.webp`

      const { error: uploadError } = await supabase.storage
        .from('covers')
        .upload(fileName, compressedFile)

      if (uploadError) throw uploadError

      const { data } = supabase.storage.from('covers').getPublicUrl(fileName)

      if (mode === 'main') {
        setCoverUrl(data.publicUrl)
      } else if (mode === 'edit' || mode === 'overlay') {
        setEditFields(prev => ({ ...prev, cover_url: data.publicUrl }))
      }
      return data.publicUrl
    } catch (error) {
      alert('Upload error: ' + error.message)
      return null
    } finally {
      setUploading(false)
    }
  }

  function handleDragOver(e, dragType, targetId = null) {
    e.preventDefault()
    if (dragType === 'main') setIsDraggingMain(true)
    if (dragType === 'card') setDraggingCardId(targetId)
    if (dragType === 'overlay') setIsDraggingOverlay(true)
  }

  function handleDragLeave(e, dragType) {
    e.preventDefault()
    if (dragType === 'main') setIsDraggingMain(false)
    if (dragType === 'card') setDraggingCardId(null)
    if (dragType === 'overlay') setIsDraggingOverlay(false)
  }

  async function handleDropMain(e) {
    e.preventDefault()
    setIsDraggingMain(false)
    if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return
    const file = e.dataTransfer.files[0]
    if (!file.type.startsWith('image/')) return alert('Please drop image files only!')

    if (coverUrl) {
      const oldFilename = getFilenameFromUrl(coverUrl)
      if (oldFilename) await deleteStorageFile(oldFilename)
    }
    const publicUrl = await uploadCoverImage(file, 'main')
    if (publicUrl) setCoverUrl(publicUrl)
  }

  async function handleDropEdit(e) {
    e.preventDefault()
    setDraggingCardId(null)
    if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return
    const file = e.dataTransfer.files[0]
    if (!file.type.startsWith('image/')) return alert('Please drop image files only!')

    if (editFields.cover_url && editFields.cover_url !== mangaList.find(i => i.id === editingId)?.cover_url) {
      const oldFilename = getFilenameFromUrl(editFields.cover_url)
      if (oldFilename) await deleteStorageFile(oldFilename)
    }
    const publicUrl = await uploadCoverImage(file, 'edit')
    if (publicUrl) setEditFields(prev => ({ ...prev, cover_url: publicUrl }))
  }

  async function handleDropOverlay(e) {
    e.preventDefault()
    setIsDraggingOverlay(false)
    if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return
    const file = e.dataTransfer.files[0]
    if (!file.type.startsWith('image/')) return alert('Please drop image files only!')

    if (editFields.cover_url && editFields.cover_url !== selectedSeriesPage.cover_url) {
      const oldFilename = getFilenameFromUrl(editFields.cover_url)
      if (oldFilename) await deleteStorageFile(oldFilename)
    }
    const publicUrl = await uploadCoverImage(file, 'overlay')
    if (publicUrl) setEditFields(prev => ({ ...prev, cover_url: publicUrl }))
  }

  async function handleMainFileChange(e) {
    if (!e.target.files || e.target.files.length === 0) return
    const file = e.target.files[0]
    if (coverUrl) {
      const oldFilename = getFilenameFromUrl(coverUrl)
      if (oldFilename) await deleteStorageFile(oldFilename)
    }
    const publicUrl = await uploadCoverImage(file, 'main')
    if (publicUrl) setCoverUrl(publicUrl)
  }

  async function handleEditFileChange(e) {
    if (!e.target.files || e.target.files.length === 0) return
    const file = e.target.files[0]
    if (editFields.cover_url && editFields.cover_url !== mangaList.find(i => i.id === editingId)?.cover_url) {
      const oldFilename = getFilenameFromUrl(editFields.cover_url)
      if (oldFilename) await deleteStorageFile(oldFilename)
    }
    const publicUrl = await uploadCoverImage(file, 'edit')
    if (publicUrl) setEditFields(prev => ({ ...prev, cover_url: publicUrl }))
  }

  function updateCreationLinkValue(index, value) {
    const updated = [...creationLinks]
    updated[index] = value
    setCreationLinks(updated)
  }
  function addCreationLinkField() { setCreationLinks([...creationLinks, '']) }
  function removeCreationLinkField(index) {
    const updated = creationLinks.filter((_, idx) => idx !== index)
    setCreationLinks(updated.length === 0 ? [''] : updated)
  }

  function updatePageLinkValue(index, value) {
    const updated = [...pageEditLinks]
    updated[index] = value
    setPageEditLinks(updated)
  }
  function addPageLinkField() { setPageEditLinks([...pageEditLinks, '']) }
  function removePageLinkField(index) {
    const updated = pageEditLinks.filter((_, idx) => idx !== index)
    setPageEditLinks(updated.length === 0 ? [''] : updated)
  }

  async function handleAddSeries(e) {
    e.preventDefault()
    if (!title.trim()) return
    const serializedLinks = creationLinks.map(l => l.trim()).filter(Boolean).join(',')
    try {
      const { error } = await supabase.from('reading_list').insert([
        {
          title: title.trim(),
          type,
          current_chapter: parseFloat(chapter) || 0,
          status,
          cover_url: coverUrl || null,
          reading_url: serializedLinks || null,
          user_id: session.user.id
        }
      ])
      if (error) throw error
      setTitle('')
      setCoverUrl('')
      setChapter('1')
      setCreationLinks([''])
      setShowAddForm(false)
      fetchManga()
    } catch (error) {
      alert(`Couldn't add that series: ${error.message}`)
    }
  }

  async function stepChapter(item, amount) {
    const id = ensureRowId(item, 'update the chapter for')
    if (id === null) return
    const previousCh = parseFloat(item.current_chapter) || 0
    const targetCh = Math.max(0, previousCh + amount)
    setMangaList(prev => prev.map(row => row.id === id ? { ...row, current_chapter: targetCh } : row))
    const rollback = () => setMangaList(prev => prev.map(row =>
      row.id === id && (parseFloat(row.current_chapter) || 0) === targetCh
        ? { ...row, current_chapter: previousCh }
        : row,
    ))
    try {
      const { error } = await supabase.from('reading_list').update({ current_chapter: targetCh }).eq('id', id)
      if (error) throw error
    } catch (error) {
      rollback()
      alert(`Couldn't save the chapter for "${item.title || 'this series'}": ${error.message}`)
    }
  }

  function startEditing(item) {
    const id = ensureRowId(item, 'edit')
    if (id === null) return
    setEditingId(id)
    setEditFields({
      title: item.title,
      type: item.type || 'Manga',
      current_chapter: item.current_chapter ?? 0,
      status: item.status || 'Reading',
      cover_url: item.cover_url || '',
      reading_url: item.reading_url || ''
    })
  }

  async function handleSaveCardEdits(item) {
    if (!editFields.title.trim()) return
    const id = ensureRowId(item, 'save changes to')
    if (id === null) return
    const originalItem = mangaList.find(row => row.id === id) || item
    try {
      const { error } = await supabase
        .from('reading_list')
        .update({
          title: editFields.title.trim(),
          type: editFields.type,
          current_chapter: parseFloat(editFields.current_chapter) || 0,
          status: editFields.status,
          cover_url: editFields.cover_url || null,
          reading_url: editFields.reading_url.trim() || null
        })
        .eq('id', id)

      if (error) throw error
      // Only purge the replaced cover once the row points at the new one;
      // purging first would leave a broken cover if the update failed.
      if (originalItem.cover_url && originalItem.cover_url !== editFields.cover_url) {
        const fileToPurge = getFilenameFromUrl(originalItem.cover_url)
        if (fileToPurge) await deleteStorageFile(fileToPurge)
      }
      setEditingId(null)
      fetchManga()
    } catch (error) {
      alert(`Couldn't save changes to "${item.title || 'this series'}": ${error.message}`)
    }
  }

  async function handleSaveFullPageOverlayEdits() {
    if (!editFields.title.trim()) return
    const id = ensureRowId(selectedSeriesPage, 'save changes to')
    if (id === null) return
    const previousCoverUrl = selectedSeriesPage.cover_url
    const combinedSerializedString = pageEditLinks.map(l => l.trim()).filter(Boolean).join(',')
    try {
      const { error } = await supabase
        .from('reading_list')
        .update({
          title: editFields.title.trim(),
          type: editFields.type,
          current_chapter: parseFloat(editFields.current_chapter) || 0,
          status: editFields.status,
          cover_url: editFields.cover_url || null,
          reading_url: combinedSerializedString || null
        })
        .eq('id', id)

      if (error) throw error
      // Purge the replaced cover only after the update succeeds.
      if (previousCoverUrl && previousCoverUrl !== editFields.cover_url) {
        const fileToPurge = getFilenameFromUrl(previousCoverUrl)
        if (fileToPurge) await deleteStorageFile(fileToPurge)
      }
      alert('Changes saved.')
      fetchManga()
    } catch (error) {
      alert(`Couldn't save changes: ${error.message}`)
    }
  }

  async function deleteSeries(item) {
    const id = ensureRowId(item, 'remove')
    if (id === null) return
    if (!window.confirm(`Remove "${item.title}" from your list?`)) return
    try {
      const { error } = await supabase.from('reading_list').delete().eq('id', id)
      if (error) throw error
      // Row first, cover second: if the delete fails, nothing is lost.
      // (The reverse order could purge the cover of a row that survives.)
      if (item.cover_url) {
        const fileToPurge = getFilenameFromUrl(item.cover_url)
        if (fileToPurge) await deleteStorageFile(fileToPurge)
      }
      if (selectedSeriesPage?.id === id) setSelectedSeriesPage(null)
      if (editingId === id) setEditingId(null)
      fetchManga()
    } catch (error) {
      alert(`Couldn't remove "${item.title || 'this series'}": ${error.message}`)
    }
  }

  function parseMultipleLinks(linksString) {
    if (!linksString) return []
    return linksString.split(',').map(url => url.trim()).filter(Boolean)
  }

  function getDomainName(urlStr) {
    try {
      return new URL(urlStr).hostname.replace('www.', '')
    } catch {
      return 'reading site'
    }
  }

  function handleOpenOverlayPage(item) {
    setSelectedSeriesPage(item)
    setEditFields({
      title: item.title,
      type: item.type || 'Manhwa',
      current_chapter: item.current_chapter ?? 0,
      status: item.status || 'Reading',
      cover_url: item.cover_url || '',
      reading_url: item.reading_url || ''
    })
    const existingArray = parseMultipleLinks(item.reading_url)
    setPageEditLinks(existingArray.length === 0 ? [''] : existingArray)
  }

  function clearFilters() {
    setSearchQuery('')
    setStatusFilter('All')
    setTypeFilter('All')
  }

  // Shuffle: open a random series you're reading or planning to read.
  function pickNextRead() {
    const pool = mangaList.filter(i => ['Reading', 'Plan to Read'].includes(itemStatus(i)))
    if (pool.length === 0) return
    let choice = pool[Math.floor(Math.random() * pool.length)]
    // Avoid landing on the same series twice in a row when there's a choice.
    if (pool.length > 1 && selectedSeriesPage && choice.id === selectedSeriesPage.id) {
      choice = pool[(pool.indexOf(choice) + 1) % pool.length]
    }
    handleOpenOverlayPage(choice)
  }

  const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' })
  const statusRank = (item) => {
    const rank = STATUSES.indexOf(itemStatus(item))
    return rank === -1 ? STATUSES.length : rank
  }

  const processedFilteredData = [...mangaList]
    .filter(item => matchesSearch(item.title, searchQuery))
    .filter(item => statusFilter === 'All' || itemStatus(item) === statusFilter)
    .filter(item => typeFilter === 'All' || itemType(item) === typeFilter)
    .sort((a, b) => {
      switch (sortBy) {
        case 'title-desc': return byTitle(b, a)
        case 'chapter-desc': return chapterValue(b) - chapterValue(a) || byTitle(a, b)
        case 'chapter-asc': return chapterValue(a) - chapterValue(b) || byTitle(a, b)
        case 'type': return itemType(a).localeCompare(itemType(b)) || byTitle(a, b)
        case 'status': return statusRank(a) - statusRank(b) || byTitle(a, b)
        case 'title-asc':
        default: return byTitle(a, b)
      }
    })

  const filtersActive = searchQuery.trim() !== '' || statusFilter !== 'All' || typeFilter !== 'All'
  const activeFilterCount = (statusFilter !== 'All' ? 1 : 0) + (typeFilter !== 'All' ? 1 : 0)
  const statusCounts = Object.fromEntries(
    STATUSES.map(s => [s, mangaList.filter(i => itemStatus(i) === s).length]),
  )
  const typeCounts = Object.fromEntries(
    TYPES.map(t => [t, mangaList.filter(i => itemType(i) === t).length]),
  )
  const pickPoolCount = mangaList.filter(i => ['Reading', 'Plan to Read'].includes(itemStatus(i))).length

  const readingCount = statusCounts.Reading
  const completedCount = statusCounts.Completed
  const totalChapters = mangaList.reduce((sum, item) => sum + chapterValue(item), 0)
  const totalChaptersLabel = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(totalChapters)

  const statusClass = (item) => (item.status || 'Reading').toLowerCase().replace(/\s+/g, '-')
  const typeClass = (item) => (item.type || 'Manga').toLowerCase()

  if (!session) {
    return (
      <main className="auth-page">
        <div className="auth-spines" aria-hidden="true">
          <span className="spine spine-a">SOLO</span>
          <span className="spine spine-b">BERSERK</span>
          <span className="spine spine-c">TOWER</span>
          <span className="spine spine-d">VAGABOND</span>
          <span className="spine spine-e">OMNISCIENT</span>
        </div>
        <section className="auth-panel">
          <div className="auth-top">
            <p className="brand"><span className="brand-stamp" aria-hidden="true">N</span> NexusList</p>
            <ThemePicker theme={theme} onSelectTheme={selectTheme} customAccent={customAccent} onAccentChange={changeAccent} onResetAccent={resetAccent} />
          </div>
          <h1 className="auth-title">{isSignUp ? 'Start your shelf.' : 'Welcome back.'}</h1>
          <p className="auth-subtitle">
            {isSignUp
              ? 'One place for every manga, manhua and manhwa you are following.'
              : 'Sign in to pick up right where you left off.'}
          </p>
          <form onSubmit={handleAuth} className="auth-form">
            <label className="field">
              <span>Email</span>
              <input type="email" autoComplete="email" placeholder="you@example.com" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} required />
            </label>
            <label className="field">
              <span>Password</span>
              <input type="password" autoComplete={isSignUp ? 'new-password' : 'current-password'} placeholder="••••••••" value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} required />
            </label>
            <button type="submit" className="btn btn-primary btn-block" disabled={authLoading}>
              {authLoading ? 'Please wait…' : isSignUp ? 'Create account' : 'Sign in'}
            </button>
          </form>
          <p className="auth-toggle">
            {isSignUp ? 'Already have an account? ' : 'New to NexusList? '}
            <button type="button" className="link-btn" onClick={() => setIsSignUp(!isSignUp)}>
              {isSignUp ? 'Sign in' : 'Create an account'}
            </button>
          </p>
        </section>
      </main>
    )
  }

  return (
    <div className="app">
      {selectedSeriesPage && (
        <div className="overlay" role="dialog" aria-modal="true" aria-label={`Edit ${selectedSeriesPage.title}`} onClick={() => setSelectedSeriesPage(null)}>
          <div className="overlay-sheet" onClick={(e) => e.stopPropagation()}>
            <header className="overlay-head">
              <button type="button" className="btn btn-ghost btn-small" onClick={() => setSelectedSeriesPage(null)}>← Back to shelf</button>
              <span className={`type-chip type-${(editFields.type || 'Manhwa').toLowerCase()}`}>{editFields.type || 'Manhwa'}</span>
            </header>

            <div className="overlay-body">
              <div className="overlay-cover-col">
                <div
                  className={`cover-drop overlay-cover ${isDraggingOverlay ? 'drag-active' : ''}`}
                  onDragOver={(e) => handleDragOver(e, 'overlay')}
                  onDragLeave={(e) => handleDragLeave(e, 'overlay')}
                  onDrop={handleDropOverlay}
                >
                  {editFields.cover_url ? (
                    <img src={editFields.cover_url} alt={`Cover of ${selectedSeriesPage.title}`} />
                  ) : (
                    <span className="cover-placeholder" aria-hidden="true">{coverInitial(selectedSeriesPage.title)}</span>
                  )}
                  <label htmlFor="overlay-file-picker" className="cover-drop-label">
                    {uploading ? 'Uploading…' : 'Change cover'}
                  </label>
                  <input id="overlay-file-picker" type="file" accept="image/*" className="visually-hidden" onChange={(e) => e.target.files[0] && uploadCoverImage(e.target.files[0], 'overlay')} />
                </div>
                <p className="hint">Tap the cover or drag an image onto it. Covers are shrunk automatically before upload.</p>
                <button type="button" className="btn btn-danger-ghost btn-block" onClick={() => deleteSeries(selectedSeriesPage)}>
                  Remove from my list
                </button>
              </div>

              <div className="overlay-form-col">
                <h2 className="overlay-title">{selectedSeriesPage.title}</h2>

                <label className="field">
                  <span>Title</span>
                  <input type="text" value={editFields.title} onChange={(e) => setEditFields({ ...editFields, title: e.target.value })} />
                </label>

                <div className="field-row">
                  <div className="field">
                    <span>Status</span>
                    <Dropdown value={editFields.status} options={STATUS_OPTIONS} ariaLabel="Status" onChange={(v) => setEditFields({ ...editFields, status: v })} />
                  </div>
                  <div className="field">
                    <span>Type</span>
                    <Dropdown value={editFields.type} options={TYPE_OPTIONS} ariaLabel="Type" onChange={(v) => setEditFields({ ...editFields, type: v })} />
                  </div>
                  <label className="field field-narrow">
                    <span>Chapter</span>
                    <input type="number" step="0.1" min="0" value={editFields.current_chapter} onChange={(e) => setEditFields({ ...editFields, current_chapter: e.target.value })} />
                  </label>
                </div>

                <div className="links-editor">
                  <div className="links-editor-head">
                    <span>Where you read it</span>
                    <button type="button" className="btn btn-ghost btn-small" onClick={addPageLinkField}>+ Add a site</button>
                  </div>
                  {pageEditLinks.map((lnkValue, idx) => (
                    <div key={idx} className="link-row">
                      <input type="url" placeholder="https://…" value={lnkValue} onChange={(e) => updatePageLinkValue(idx, e.target.value)} aria-label={`Reading site ${idx + 1}`} />
                      {lnkValue && <a href={lnkValue} target="_blank" rel="noreferrer" className="link-open">Open ↗</a>}
                      <button type="button" className="icon-btn" onClick={() => removePageLinkField(idx)} aria-label={`Remove reading site ${idx + 1}`}>×</button>
                    </div>
                  ))}
                </div>

                <button type="button" className="btn btn-primary btn-block" onClick={handleSaveFullPageOverlayEdits}>
                  Save changes
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <header className="topbar">
        <p className="brand"><span className="brand-stamp" aria-hidden="true">N</span> NexusList</p>
        <div className="topbar-actions">
          <span className="user-email" title={session.user.email}>{session.user.email}</span>
          <ThemePicker theme={theme} onSelectTheme={selectTheme} customAccent={customAccent} onAccentChange={changeAccent} onResetAccent={resetAccent} />
          <button type="button" className="btn btn-ghost btn-small" onClick={handleLogout}>Log out</button>
        </div>
      </header>

      <main className="page">
        <section className="shelf-head">
          <div>
            <h1 className="shelf-title">Your shelf</h1>
            <p className="shelf-stats">
              {mangaList.length} series · {readingCount} reading · {completedCount} completed · {totalChaptersLabel} chapters logged
            </p>
          </div>
          <div className="shelf-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={pickNextRead}
              disabled={pickPoolCount === 0}
              title={pickPoolCount === 0
                ? 'Add a Reading or Plan to Read series first'
                : 'Open a random Reading or Plan to Read series'}
            >
              <span aria-hidden="true">🎲</span> Pick my next read
            </button>
            <button
              type="button"
              className="btn btn-primary"
              aria-expanded={showAddForm}
              onClick={() => setShowAddForm(v => !v)}
            >
              {showAddForm ? 'Close' : '+ Add series'}
            </button>
          </div>
        </section>

        {showAddForm && (
          <form onSubmit={handleAddSeries} className="add-panel">
            <h2 className="add-title">Add a series</h2>
            <div className="add-grid">
              <label className="field field-grow">
                <span>Title</span>
                <input type="text" placeholder="e.g. Solo Leveling" value={title} onChange={(e) => setTitle(e.target.value)} required />
              </label>
              <div className="field">
                <span>Cover</span>
                <div
                  className={`cover-upload ${isDraggingMain ? 'drag-active' : ''}`}
                  onDragOver={(e) => handleDragOver(e, 'main')}
                  onDragLeave={(e) => handleDragLeave(e, 'main')}
                  onDrop={handleDropMain}
                >
                  {coverUrl && <img src={coverUrl} alt="" className="cover-upload-thumb" />}
                  <label htmlFor="main-file-input" className="cover-upload-label">
                    {uploading ? 'Uploading…' : isDraggingMain ? 'Drop the image here' : coverUrl ? 'Cover ready — change it' : 'Upload or drag a cover'}
                  </label>
                  <input id="main-file-input" type="file" accept="image/*" className="visually-hidden" onChange={handleMainFileChange} disabled={uploading} />
                </div>
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <span>Type</span>
                <Dropdown value={type} options={TYPE_OPTIONS} ariaLabel="Type" onChange={setType} />
              </div>
              <label className="field field-narrow">
                <span>Chapter</span>
                <input type="number" step="0.1" min="0" value={chapter} onChange={(e) => setChapter(e.target.value)} required />
              </label>
              <div className="field">
                <span>Status</span>
                <Dropdown value={status} options={STATUS_OPTIONS} ariaLabel="Status" onChange={setStatus} />
              </div>
            </div>

            <div className="links-editor">
              <div className="links-editor-head">
                <span>Where you read it <em>(optional)</em></span>
                <button type="button" className="btn btn-ghost btn-small" onClick={addCreationLinkField}>+ Add a site</button>
              </div>
              {creationLinks.map((lnkValue, idx) => (
                <div key={idx} className="link-row">
                  <input
                    type="url"
                    placeholder="https://…"
                    value={lnkValue}
                    onChange={(e) => updateCreationLinkValue(idx, e.target.value)}
                    aria-label={`Reading site ${idx + 1}`}
                  />
                  <button type="button" className="icon-btn" onClick={() => removeCreationLinkField(idx)} aria-label={`Remove reading site ${idx + 1}`}>×</button>
                </div>
              ))}
            </div>

            <div className="add-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setShowAddForm(false)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={uploading}>Add to shelf</button>
            </div>
          </form>
        )}

        <div className="toolbar">
          <label className="search">
            <span className="visually-hidden">Search titles</span>
            <input type="search" placeholder="Search your shelf…" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} />
          </label>
          <div className="segmented" role="group" aria-label="View mode">
            <button type="button" aria-pressed={viewMode === 'grid'} className={viewMode === 'grid' ? 'segmented-active' : ''} onClick={() => setViewMode('grid')}>Covers</button>
            <button type="button" aria-pressed={viewMode === 'list'} className={viewMode === 'list' ? 'segmented-active' : ''} onClick={() => setViewMode('list')}>List</button>
          </div>
          <div className="sort">
            <span aria-hidden="true">Sort by</span>
            <Dropdown value={sortBy} options={SORT_OPTIONS} ariaLabel="Sort shelf by" variant="sort" onChange={setSortBy} />
          </div>
          <button
            type="button"
            className={`filters-toggle${activeFilterCount > 0 ? ' filters-toggle-active' : ''}`}
            aria-expanded={filtersOpen}
            aria-controls="filter-panel"
            aria-label={activeFilterCount > 0 ? `Filters, ${activeFilterCount} active` : 'Filters'}
            onClick={() => setFiltersOpen(v => !v)}
          >
            Filters
            {activeFilterCount > 0 && (
              <span className="filters-badge">{activeFilterCount} active</span>
            )}
            <span className="filters-chevron" aria-hidden="true">▾</span>
          </button>
        </div>

        <div className="filter-bar">
          <div
            id="filter-panel"
            className={`filter-panel${filtersOpen ? ' filter-panel-open' : ''}`}
            inert={!filtersOpen}
          >
            <div className="filter-panel-inner">
          <div className="filter-groups">
            <div className="filter-group" role="group" aria-label="Filter by status">
              <span className="filter-label" aria-hidden="true">Status</span>
              <div className="chip-row">
                <button
                  type="button"
                  className={`filter-chip ${statusFilter === 'All' ? 'filter-chip-active' : ''}`}
                  aria-pressed={statusFilter === 'All'}
                  onClick={() => setStatusFilter('All')}
                >
                  All <span className="chip-count">{mangaList.length}</span>
                </button>
                {STATUSES.map(s => (
                  <button
                    key={s}
                    type="button"
                    className={`filter-chip ${statusFilter === s ? 'filter-chip-active' : ''}`}
                    aria-pressed={statusFilter === s}
                    onClick={() => setStatusFilter(s)}
                  >
                    <span className={`status-dot status-${s.toLowerCase().replace(/\s+/g, '-')}`} aria-hidden="true" />
                    {s} <span className="chip-count">{statusCounts[s]}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="filter-group" role="group" aria-label="Filter by type">
              <span className="filter-label" aria-hidden="true">Type</span>
              <div className="chip-row">
                <button
                  type="button"
                  className={`filter-chip ${typeFilter === 'All' ? 'filter-chip-active' : ''}`}
                  aria-pressed={typeFilter === 'All'}
                  onClick={() => setTypeFilter('All')}
                >
                  All <span className="chip-count">{mangaList.length}</span>
                </button>
                {TYPES.map(t => (
                  <button
                    key={t}
                    type="button"
                    className={`filter-chip ${typeFilter === t ? 'filter-chip-active' : ''}`}
                    aria-pressed={typeFilter === t}
                    onClick={() => setTypeFilter(t)}
                  >
                    <span className={`chip-type-dot type-${t.toLowerCase()}`} aria-hidden="true">●</span>
                    {t} <span className="chip-count">{typeCounts[t]}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
            </div>
          </div>
          {filtersActive && (
            <p className="results-row" aria-live="polite">
              <span>Showing <strong>{processedFilteredData.length}</strong> of {mangaList.length}</span>
              <button type="button" className="link-btn" onClick={clearFilters}>Clear filters</button>
            </p>
          )}
        </div>

        {loading ? (
          <div className="state-box" role="status">
            <div className="spinner" aria-hidden="true" />
            <p>Loading your shelf…</p>
          </div>
        ) : processedFilteredData.length === 0 ? (
          <div className="state-box">
            <p className="state-title">{mangaList.length === 0 ? 'Your shelf is empty' : 'No series match those filters'}</p>
            <p className="state-text">
              {mangaList.length === 0
                ? 'Add the first series you are following and it will live here.'
                : 'Nothing on your shelf matches the current search and filters. Clear them to see everything again.'}
            </p>
            {mangaList.length === 0 ? (
              <button type="button" className="btn btn-primary" onClick={() => setShowAddForm(true)}>+ Add your first series</button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={clearFilters}>Clear filters</button>
            )}
          </div>
        ) : viewMode === 'grid' ? (
          <ul className="shelf-grid">
            {processedFilteredData.map((item, itemIndex) => {
              const isCardEditing = editingId !== null && item.id != null && editingId === item.id
              const isDraggingOnCard = draggingCardId !== null && item.id != null && draggingCardId === item.id
              const links = parseMultipleLinks(item.reading_url)

              return (
                <li key={item.id ?? `missing-id-${itemIndex}`} className={`card ${isCardEditing ? 'card-editing' : ''}`}>
                  <div className="card-cover-wrap">
                    <button
                      type="button"
                      className="card-cover-btn"
                      onClick={() => handleOpenOverlayPage(item)}
                      aria-label={`Open details for ${item.title || 'untitled series'}`}
                    >
                      {item.cover_url ? (
                        <img src={item.cover_url} alt="" loading="lazy" className="card-cover" />
                      ) : (
                        <span className="cover-placeholder" aria-hidden="true">{coverInitial(item.title)}</span>
                      )}
                    </button>
                    <span className={`type-chip type-${typeClass(item)}`}>{item.type || 'Manga'}</span>
                    <button
                      type="button"
                      className="card-delete"
                      onClick={() => deleteSeries(item)}
                      aria-label={`Remove ${item.title || 'series'} from your list`}
                    >×</button>
                  </div>

                  {isCardEditing ? (
                    <div className="card-edit">
                      <label className="field">
                        <span>Title</span>
                        <input type="text" value={editFields.title} onChange={(e) => setEditFields({ ...editFields, title: e.target.value })} />
                      </label>
                      <div className="field">
                        <span>Cover</span>
                        <div
                          className={`cover-upload ${isDraggingOnCard ? 'drag-active' : ''}`}
                          onDragOver={(e) => handleDragOver(e, 'card', item.id ?? null)}
                          onDragLeave={(e) => handleDragLeave(e, 'card')}
                          onDrop={handleDropEdit}
                        >
                          <label htmlFor={`edit-file-${item.id ?? itemIndex}`} className="cover-upload-label">
                            {uploading ? 'Uploading…' : 'Upload or drag a cover'}
                          </label>
                          <input id={`edit-file-${item.id ?? itemIndex}`} type="file" accept="image/*" className="visually-hidden" onChange={handleEditFileChange} disabled={uploading} />
                        </div>
                      </div>
                      <label className="field">
                        <span>Reading sites <em>(comma-separated)</em></span>
                        <input type="text" value={editFields.reading_url || ''} onChange={(e) => setEditFields({ ...editFields, reading_url: e.target.value })} />
                      </label>
                      <div className="field-row">
                        <div className="field">
                          <span>Type</span>
                          <Dropdown value={editFields.type} options={TYPE_OPTIONS} ariaLabel="Type" onChange={(v) => setEditFields({ ...editFields, type: v })} />
                        </div>
                        <label className="field field-narrow">
                          <span>Chapter</span>
                          <input type="number" step="0.1" min="0" value={editFields.current_chapter} onChange={(e) => setEditFields({ ...editFields, current_chapter: e.target.value })} />
                        </label>
                      </div>
                      <div className="field">
                        <span>Status</span>
                        <Dropdown value={editFields.status} options={STATUS_OPTIONS} ariaLabel="Status" onChange={(v) => setEditFields({ ...editFields, status: v })} />
                      </div>
                      <div className="card-edit-actions">
                        <button type="button" className="btn btn-ghost btn-small" onClick={() => setEditingId(null)}>Cancel</button>
                        <button type="button" className="btn btn-primary btn-small" onClick={() => handleSaveCardEdits(item)} disabled={uploading}>Save</button>
                      </div>
                    </div>
                  ) : (
                    <div className="card-body">
                      <SeriesTitle title={item.title || 'Untitled series'} className="card-title" onClick={() => handleOpenOverlayPage(item)} />
                      <p className="card-meta">
                        <span className={`status-dot status-${statusClass(item)}`} aria-hidden="true" />
                        <span className="card-meta-text">{item.status || 'Reading'}</span>
                      </p>
                      <div className="stepper" aria-label={`Chapter progress for ${item.title || 'series'}`}>
                        <button type="button" onClick={() => stepChapter(item, -1)} aria-label="Previous chapter">−</button>
                        <span className={stepperValueClass(item)}>Ch {item.current_chapter ?? 0}</span>
                        <button type="button" onClick={() => stepChapter(item, 1)} aria-label="Next chapter">+</button>
                      </div>
                      <div className="card-actions">
                        {links.length > 0 && (
                          <a
                            href={links[0]}
                            target="_blank"
                            rel="noreferrer"
                            className="btn btn-continue btn-small"
                            aria-label={`Continue reading ${item.title || 'this series'} on ${getDomainName(links[0])} (opens in a new tab)`}
                            title={`Continue on ${getDomainName(links[0])}`}
                          >
                            Continue <span className="continue-word">reading&nbsp;</span><span aria-hidden="true">↗</span>
                          </a>
                        )}
                        <button type="button" className="btn btn-ghost btn-small card-edit-btn" onClick={() => startEditing(item)}>Edit</button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <ul className="shelf-list">
            {processedFilteredData.map((item, itemIndex) => {
              const links = parseMultipleLinks(item.reading_url)
              return (
                <li key={item.id ?? `missing-id-${itemIndex}`} className="list-row">
                  <button type="button" className="list-thumb-btn" onClick={() => handleOpenOverlayPage(item)} aria-label={`Open details for ${item.title || 'untitled series'}`}>
                    {item.cover_url ? (
                      <img src={item.cover_url} alt="" loading="lazy" className="list-thumb" />
                    ) : (
                      <span className="cover-placeholder cover-placeholder-small" aria-hidden="true">{coverInitial(item.title)}</span>
                    )}
                  </button>
                  <div className="list-main">
                    <SeriesTitle title={item.title || 'Untitled series'} className="list-title" onClick={() => handleOpenOverlayPage(item)} />
                    <p className="card-meta">
                      <span className={`type-chip type-chip-inline type-${typeClass(item)}`}>{item.type || 'Manga'}</span>
                      <span className={`status-dot status-${statusClass(item)}`} aria-hidden="true" />
                      <span className="card-meta-text">{item.status || 'Reading'}</span>
                    </p>
                    {links.length > 1 && (
                      <p className="list-links">
                        <span>Also on</span>
                        {links.slice(1).map((lnk, idx) => (
                          <a key={idx} href={lnk} target="_blank" rel="noreferrer">{getDomainName(lnk)} ↗</a>
                        ))}
                      </p>
                    )}
                  </div>
                  <div className="list-side">
                    <div className="stepper stepper-compact" aria-label={`Chapter progress for ${item.title || 'series'}`}>
                      <button type="button" onClick={() => stepChapter(item, -1)} aria-label="Previous chapter">−</button>
                      <span className={stepperValueClass(item)}>Ch {item.current_chapter ?? 0}</span>
                      <button type="button" onClick={() => stepChapter(item, 1)} aria-label="Next chapter">+</button>
                    </div>
                    <div className="list-actions">
                      {links.length > 0 && (
                        <a
                          href={links[0]}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-continue btn-small"
                          aria-label={`Continue reading ${item.title || 'this series'} on ${getDomainName(links[0])} (opens in a new tab)`}
                          title={`Continue on ${getDomainName(links[0])}`}
                        >
                          Continue <span className="continue-word">reading&nbsp;</span><span aria-hidden="true">↗</span>
                        </a>
                      )}
                      <button type="button" className="btn btn-ghost btn-small" onClick={() => handleOpenOverlayPage(item)}>Details</button>
                      <button type="button" className="btn btn-ghost btn-small btn-danger-text" onClick={() => deleteSeries(item)}>Remove</button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </main>

      <footer className="footer">
        <p>NexusList · manga, manhua &amp; manhwa, one shelf</p>
      </footer>
    </div>
  )
}

export default App
