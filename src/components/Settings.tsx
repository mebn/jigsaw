import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useApp } from '../lib/app.ts'
import type { Theme } from '../lib/app.ts'
import { BACKGROUNDS, PRESETS } from '../lib/background.ts'
import {
  Changelog as ChangelogIcon,
  Chevron,
  Clock,
  External,
  Gear,
  GitHub,
  Help,
  Lock,
  Moon,
  Note,
  Palette,
  Piece,
  Sound,
  Sun,
  Undo,
  User,
  Wrench,
} from './icons.tsx'
import ColorPicker from './ColorPicker.tsx'
import Feedback from './Feedback.tsx'
import Dialog from './Dialog.tsx'
import { useLinger } from '../lib/linger.ts'
import PrivateRoom from './PrivateRoom.tsx'
import { isPlainKey, useEscapeFallback, useMenu } from '../lib/overlays.ts'

// The panels and windows behind it, loaded when the dialog first opens.
const loadChangelog = () => import('./Changelog.tsx')
const loadAccount = () => import('./AccountPanel.tsx')
const loadHelp = () => import('./Help.tsx')
const Changelog = lazy(loadChangelog)
const AccountPanel = lazy(() => loadAccount().then((m) => ({ default: m.AccountPanel })))
const HelpPanel = lazy(loadHelp)

// Header button for the settings: a gear that opens the dialog, or with icon your own circle (icon, in
// a button of buttonClass) with a small gear on it, which opens a menu: a card with your picture and name
// that goes to your account (or the login window when not logged in), a button for the settings beside it,
// and under them children, given a function that closes the menu (the players, see Players). The dialog has its panels in a list down the side:
// general (sounds and such, then feedback, the changelog and the source link), appearance (dark mode and
// the table's background), account, and in a jigsaw (help) how to play.
// In development (npm run dev) general also has the dev menu switch.
// In a private jigsaw general also has a button that shows its link.
// openRef.current(panel) opens it on that panel, as H does with how to play (see Room).
// Escape opens it when nothing else takes it (see overlays.ts). The dialog closes on Escape.
type SettingsPanel = 'general' | 'appearance' | 'account' | 'help'
// What Settings puts in openRef: opens the dialog on a panel.
export type OpenSettings = (panel: SettingsPanel) => void

interface SettingsProps {
  privateRoom?: boolean
  help?: boolean
  icon?: ReactNode
  buttonClass?: string
  label?: string
  children?: (close: () => void) => ReactNode
  openRef?: RefObject<OpenSettings | null>
}

interface PanelRow {
  key: SettingsPanel
  title: string
  icon: ReactNode
  shortcut?: string
}

// A theme's table background: its colour, which opens a picker below, and a button back to the usual one
// once it's changed.
function BackgroundRow({ theme, title, icon, open, onToggle }: { theme: Theme; title: string; icon: ReactNode; open: boolean; onToggle: () => void }) {
  const { background, setBackground } = useApp()
  const color = background[theme]
  const shown = color ?? BACKGROUNDS[theme]
  const set = (c: string) => setBackground(theme, c === BACKGROUNDS[theme] ? null : c)
  return (
    <>
      <div className="color-line">
        <button className="settings-row" aria-expanded={open} onClick={onToggle}>
          {icon}
          <span>{title}</span>
          <span className="color-code">{shown}</span>
          <span className="color-swatch" style={{ background: shown }} aria-hidden="true" />
        </button>
        {color && (
          <button className="color-reset" onClick={() => setBackground(theme, null)} aria-label={`Reset the ${theme} mode background`} data-tip="Reset">
            <Undo />
          </button>
        )}
      </div>
      {open && <ColorPicker value={shown} onChange={set} label={`${title} background`} presets={PRESETS[theme]} />}
    </>
  )
}

export default function Settings({ privateRoom = false, help = false, icon, buttonClass = 'icon-btn', label = icon ? 'Settings and account' : 'Settings', openRef, children }: SettingsProps) {
  const {
    name, theme, toggleTheme, autoHide, toggleAutoHide, sound, toggleSound,
    awayRecap, toggleAwayRecap, devMenu, toggleDevMenu, roomId, openLogin,
  } = useApp()
  const [sharing, setSharing] = useState(false)
  const closeSharing = useCallback(() => setSharing(false), [])
  // Null when closed. The last panel stays up while the dialog closes.
  const [panel, setPanel] = useState<SettingsPanel | null>(null)
  const close = useCallback(() => setPanel(null), [])
  const [shown, closing] = useLinger(panel)
  // The menu under your circle.
  const [menu, setMenu] = useState(false)
  const [menuShown, menuClosing] = useLinger(menu)
  const wrap = useRef<HTMLSpanElement>(null)
  const menuBox = useRef<HTMLDivElement>(null)
  useMenu(menu, () => setMenu(false), [wrap], { closeOnScroll: false })
  const pick = (p: SettingsPanel) => {
    setMenu(false)
    setPanel(p)
  }
  const [changelog, setChangelog] = useState(false)
  const closeChangelog = useCallback(() => setChangelog(false), [])
  const [changelogShown, changelogClosing] = useLinger(changelog)
  const [feedback, setFeedback] = useState(false)
  const closeFeedback = useCallback(() => setFeedback(false), [])
  const [feedbackShown, feedbackClosing] = useLinger(feedback)
  const dark = theme === 'dark'
  // The theme whose background is being picked.
  const [picking, setPicking] = useState<Theme | null>(null)
  const pickingToggle = (t: Theme) => () => setPicking((p) => (p === t ? null : t))

  const panels = ([
    { key: 'general', title: 'General', icon: <Gear /> },
    { key: 'appearance', title: 'Appearance', icon: <Palette /> },
    { key: 'account', title: 'Account', icon: <User /> },
    help && { key: 'help', title: 'How to play', icon: <Help />, shortcut: 'H' },
  ] as (PanelRow | false)[]).filter((p) => !!p)

  useEffect(() => {
    if (!openRef) return
    openRef.current = (p) => {
      setMenu(false)
      setPanel(p)
    }
    return () => {
      openRef.current = null
    }
  }, [openRef])

  // The keyboard goes on from the menu once it opens.
  useEffect(() => {
    if (menu) menuBox.current?.focus({ preventScroll: true })
  }, [menu])

  useEffect(() => {
    if (!panel && !menu) return
    Promise.all([loadChangelog(), loadAccount(), loadHelp()]).catch(() => {})
  }, [panel, menu])

  useEscapeFallback((e) => {
    if (e.repeat || e.shiftKey || !!roomId !== help) return false
    if (icon) setMenu(true)
    else setPanel('general')
    return true
  }, 0)

  // While it's open, H goes to how to play, and from there closes it.
  const helpKey = (e: KeyboardEvent) => {
    if (!help || e.key.toLowerCase() !== 'h' || !isPlainKey(e)) return
    e.preventDefault()
    setPanel((p) => (p === 'help' ? null : 'help'))
  }

  // Closes the dialog, then opens what the row is for.
  const then = (fn: () => void) => () => {
    setPanel(null)
    fn()
  }

  return (
    <span className="settings" ref={wrap}>
      <button
        className={`${buttonClass}${panel || menu ? ' on' : ''}`}
        onClick={() => (icon ? setMenu((m) => !m) : setPanel((p) => (p ? null : 'general')))}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={icon ? menu : undefined}
        aria-keyshortcuts="Escape"
        data-tip={menu ? undefined : label}
        data-key="Esc"
      >
        {icon ?? <Gear />}
        {icon && (
          <span className="gear-badge">
            <Gear />
          </span>
        )}
      </button>
      {menuShown && (
        <div ref={menuBox} className={`players-menu you-menu${menuClosing ? ' closing' : ''}`} role="group" aria-label={label} tabIndex={-1}>
          <div className="you-row">
            <button className="you-card" onClick={() => (name ? pick('account') : (setMenu(false), openLogin()))}>
              {icon}
              <span className="you-who">
                <span className="you-name">{name ?? 'Not logged in'}</span>
                <span className="you-sub">{name ? 'Account' : 'Log in or sign up'}</span>
              </span>
              <Chevron />
            </button>
            <button className="you-settings" onClick={() => pick('general')} aria-label="Settings" data-tip="Settings">
              <Gear />
            </button>
          </div>
          {children?.(() => setMenu(false))}
        </div>
      )}
      {shown && (
        <Dialog title="Settings" className="settings-dialog" bodyClass="settings-body" onClose={close} closing={closing} onKey={helpKey}>
          <nav className="settings-nav" aria-label="Settings">
            {panels.map((p) => (
              <button
                key={p.key}
                className={`settings-row${p.key === shown ? ' on' : ''}`}
                aria-current={p.key === shown ? 'page' : undefined}
                aria-keyshortcuts={p.shortcut}
                onClick={() => setPanel(p.key)}
              >
                {p.icon}
                <span>{p.title}</span>
                {p.shortcut && <kbd className="settings-key">{p.shortcut}</kbd>}
              </button>
            ))}
          </nav>
          <div className={`settings-panel settings-${shown}`} key={shown}>
            {shown === 'general' && (
              <>
                <section className="settings-section" aria-labelledby="settings-prefs">
                  <h2 className="label" id="settings-prefs">Preferences</h2>
                  <button className="settings-row" role="switch" aria-checked={sound} onClick={toggleSound}>
                    <Sound />
                    <span>Sounds</span>
                    <span className={`switch${sound ? ' on' : ''}`} aria-hidden="true" />
                  </button>
                  <button className="settings-row" role="switch" aria-checked={awayRecap} onClick={toggleAwayRecap}>
                    <Piece />
                    <span>While you were away</span>
                    <span className={`switch${awayRecap ? ' on' : ''}`} aria-hidden="true" />
                  </button>
                  {import.meta.env.DEV && (
                    <button className="settings-row" role="switch" aria-checked={devMenu} onClick={toggleDevMenu}>
                      <Wrench />
                      <span>Dev menu</span>
                      <span className={`switch${devMenu ? ' on' : ''}`} aria-hidden="true" />
                    </button>
                  )}
                </section>
                {privateRoom && (
                  <section className="settings-section" aria-labelledby="settings-jigsaw">
                    <h2 className="label" id="settings-jigsaw">This jigsaw</h2>
                    <button className="settings-row" onClick={then(() => setSharing(true))}>
                      <Lock />
                      <span>Private room</span>
                    </button>
                  </section>
                )}
                <section className="settings-section" aria-labelledby="settings-about">
                  <h2 className="label" id="settings-about">About</h2>
                  <button className="settings-row" onClick={then(() => setFeedback(true))}>
                    <Note />
                    <span>Send feedback</span>
                  </button>
                  <button className="settings-row" onClick={then(() => setChangelog(true))}>
                    <ChangelogIcon />
                    <span>Changelog</span>
                  </button>
                  <a
                    className="settings-row"
                    href="https://github.com/mebn/jigsaw"
                    title="Opens in a new tab"
                    aria-label="Source on GitHub (opens in a new tab)"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <GitHub />
                    <span>Source on GitHub</span>
                    <External className="settings-ext" />
                  </a>
                </section>
              </>
            )}
            {shown === 'appearance' && (
              <>
                <section className="settings-section" aria-labelledby="settings-look">
                  <h2 className="label" id="settings-look">Look</h2>
                  <button className="settings-row" role="switch" aria-checked={dark} onClick={toggleTheme}>
                    <Moon />
                    <span>Dark mode</span>
                    <span className={`switch${dark ? ' on' : ''}`} aria-hidden="true" />
                  </button>
                  <button className="settings-row" role="switch" aria-checked={autoHide} onClick={toggleAutoHide}>
                    <Clock />
                    <span>Auto-hide controls</span>
                    <span className={`switch${autoHide ? ' on' : ''}`} aria-hidden="true" />
                  </button>
                </section>
                <section className="settings-section" aria-labelledby="settings-background">
                  <h2 className="label" id="settings-background">Table background</h2>
                  <BackgroundRow theme="light" title="Light mode" icon={<Sun />} open={picking === 'light'} onToggle={pickingToggle('light')} />
                  <BackgroundRow theme="dark" title="Dark mode" icon={<Moon />} open={picking === 'dark'} onToggle={pickingToggle('dark')} />
                </section>
              </>
            )}
            <Suspense fallback={null}>
              {shown === 'account' && <AccountPanel onClose={close} />}
              {shown === 'help' && <HelpPanel />}
            </Suspense>
          </div>
        </Dialog>
      )}
      {sharing && roomId && <PrivateRoom id={roomId} onClose={closeSharing} />}
      {changelogShown && (
        <Suspense fallback={null}>
          <Changelog onClose={closeChangelog} closing={changelogClosing} />
        </Suspense>
      )}
      {feedbackShown && <Feedback onClose={closeFeedback} closing={feedbackClosing} />}
    </span>
  )
}
