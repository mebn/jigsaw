import { useState } from 'react'
import type { FormEvent } from 'react'
import { api } from '../lib/api.ts'
import { LIMITS } from '../../shared/protocol.ts'
import type { PlayerLogin } from '../../shared/protocol.ts'
import { Arrow } from './icons.tsx'
import TextField from './TextField.tsx'
import Dialog from './Dialog.tsx'
import Tabs from './Tabs.tsx'

// Email and password fields with a submit button. onSubmit(email, password) rejects with the
// reason it failed, which is shown under the fields. With create, the password is a new one.
// focus puts the cursor in the email field straight away.
interface EmailFormProps {
  action: string
  create?: boolean
  focus?: boolean
  onSubmit: (email: string, password: string) => Promise<unknown>
}

export function EmailForm({ action, create = false, focus = true, onSubmit }: EmailFormProps) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (!email.trim() || !password || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(email.trim(), password)
    } catch (err) {
      setError((err as Error).message || 'Something went wrong, try again')
      setBusy(false)
    }
  }

  return (
    <form className="email-form" onSubmit={submit}>
      <TextField
        bad={!!error}
        type="email"
        autoFocus={focus}
        value={email}
        onChange={(e) => (setEmail(e.target.value), setError(''))}
        placeholder="Email"
        autoCapitalize="none"
        autoComplete="email"
        spellCheck={false}
        maxLength={LIMITS.email}
        aria-label="Email"
        title="Email"
      />
      <TextField
        bad={!!error}
        type="password"
        value={password}
        onChange={(e) => (setPassword(e.target.value), setError(''))}
        placeholder={create ? `Password, at least ${LIMITS.password} characters` : 'Password'}
        autoComplete={create ? 'new-password' : 'current-password'}
        aria-label="Password"
        title="Password"
      />
      {error && <p className="modal-error">{error[0].toUpperCase() + error.slice(1)}</p>}
      <button className="primary wide" disabled={!email.trim() || !password || busy} title={action}>
        {busy ? <span className="spin" /> : action}
        {!busy && <Arrow />}
      </button>
    </form>
  )
}

// The two ways in, as tabs under the login dialog's title.
type TabMode = 'name' | 'email'
const TABS: { key: TabMode; title: string; hint: string }[] = [
  { key: 'name', title: 'New player', hint: 'Pick a name' },
  { key: 'email', title: 'Email', hint: 'Log in with email and password' },
]

// Modal for signing up with a name ('name') or logging in with an email and password ('email'),
// one tab each. 'returning' greets someone whose browser knew them only by name (from before
// logins) when that name already has a player: they log in, or start fresh.
export type AccountMode = TabMode | 'returning'

interface AccountPromptProps {
  mode: AccountMode
  name?: string
  onDone: (p: PlayerLogin) => void
  onCancel: () => void
}

export default function AccountPrompt({ mode: start, name, onDone, onCancel }: AccountPromptProps) {
  const [mode, setMode] = useState<AccountMode>(start)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const signUp = async (v: string) => {
    if (!v || busy) return
    setBusy(true)
    setError('')
    try {
      onDone(await api.signUp(v))
    } catch {
      setError('Could not save your name, try again')
    } finally {
      setBusy(false)
    }
  }

  const switchTo = (m: AccountMode) => {
    setMode(m)
    setValue('')
    setError('')
  }

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    signUp(value.trim().slice(0, LIMITS.name))
  }

  const returning = mode === 'returning'

  // One dialog for every tab, so switching tabs only changes what's in it.
  return (
    <Dialog title={returning ? `Welcome back, ${name}` : 'Log in'} className="prompt" onClose={onCancel}>
      {!returning && (
        <div className="dialog-tabs">
          <Tabs tabs={TABS} value={mode} onChange={switchTo} label="Log in or sign up" />
        </div>
      )}
      {mode === 'name' ? (
        <form className="prompt-form" onSubmit={submit}>
          <p className="modal-text">Pick a name to play with. Everyone in the jigsaw sees it.</p>
          <div className="field-stack">
            <TextField
              bad={!!error}
              autoFocus
              value={value}
              onChange={(e) => {
                setValue(e.target.value)
                setError('')
              }}
              placeholder="Name"
              maxLength={LIMITS.name}
              autoCapitalize="none"
              autoComplete="nickname"
              spellCheck={false}
              aria-label="Name"
              title="Name"
            />
            {error && <p className="modal-error">{error}</p>}
            <button className="primary wide" disabled={!value.trim() || busy} title="Continue">
              {busy ? <span className="spin" /> : 'Continue'}
              {!busy && <Arrow />}
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="modal-text">
            {returning
              ? `There is already a player called ${name}. If that's you, log in with your email and password.`
              : 'Enter the email and password you added to your account.'}
          </p>
          <EmailForm action="Log in" onSubmit={async (email, password) => onDone(await api.loginEmail(email, password))} />
          {returning && (
            <>
              {error && <p className="modal-error">{error}</p>}
              <button type="button" className="link" onClick={() => signUp(name!)} disabled={busy}>
                Not you, or no email? Start fresh as a new {name}
              </button>
            </>
          )}
        </>
      )}
    </Dialog>
  )
}
